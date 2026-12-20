import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeSkillUri } from '../../shared/skill-registry-types.js';
import { buildProjectSkillRegistry, buildUserSkillRegistry } from '../../src/context/skill-registry-builder.js';
import { getSkillRegistryManagementSnapshot, getSkillRegistryPathsForManagement, writeSkillRegistryManagementSnapshot } from '../../src/context/skill-registry.js';
import {
  AGENT_SKILLS_ACTION,
  AGENT_SKILLS_ERROR,
  AGENT_SKILLS_FEATURED_CATALOG,
  AGENT_SKILLS_FEATURED_CATEGORY,
  AGENT_SKILLS_LIMITS,
  AGENT_SKILLS_MSG,
  AGENT_SKILL_OP_PHASE,
  groupAgentSkillSelectionsBySource,
  isAgentSkillName,
  isAgentSkillRepository,
  isAgentSkillSource,
  readAgentSkillsRunRequest,
} from '../../shared/agent-skills.js';
import {
  INSTALLER_MIRROR_NPM_REGISTRY,
  INSTALLER_OFFICIAL_NPM_REGISTRY,
} from '../../shared/installer-contract.js';
import {
  agentSkillsCliArguments,
  createAgentSkillsCliRunner,
  createAgentSkillsRunner,
  expandAgentSkillReferences,
  handleAgentSkillsCommand,
  hasCommand,
  listAgentSkills,
  resolveAgentSkillReference,
} from '../../src/daemon/agent-skills.js';

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function home(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'imcodes-agent-skills-'));
  cleanup.push(dir);
  return dir;
}

async function skill(root: string, name: string, frontMatter: string, body: string = `\n# ${name}\n`): Promise<string> {
  const dir = join(root, '.agents', 'skills', name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), `---\n${frontMatter}\n---\n${body}`);
  return dir;
}

describe('listAgentSkills', () => {
  it('lists each skill in ~/.agents/skills with its description and recorded source', async () => {
    const root = await home();
    await skill(root, 'wecomcli-doc', 'name: wecomcli-doc\ndescription: 企业微信文档\nversion: 3\nmetadata:\n  owner: someone');
    await skill(root, 'handmade', 'name: handmade\ndescription: "Made by hand"');
    await writeFile(join(root, '.agents', '.skill-lock.json'), JSON.stringify({
      version: 3,
      skills: { 'wecomcli-doc': { source: 'WeComTeam/wecom-cli', sourceUrl: 'https://github.com/WeComTeam/wecom-cli.git', installedAt: '2026-09-19T03:33:55.955Z', updatedAt: '2026-09-19T03:33:55.955Z' } },
    }));

    expect(await listAgentSkills(root)).toEqual([
      {
        name: 'handmade',
        description: 'Made by hand',
        layer: 'user_default',
        displayPath: '~/.agents/skills/handmade',
        uri: 'skill://user_default/handmade',
      },
      {
        name: 'wecomcli-doc',
        // Extra frontmatter keys belong to the skill; they are not a reason to hide it.
        description: '企业微信文档',
        source: 'WeComTeam/wecom-cli',
        sourceUrl: 'https://github.com/WeComTeam/wecom-cli.git',
        installedAt: '2026-09-19T03:33:55.955Z',
        updatedAt: '2026-09-19T03:33:55.955Z',
        layer: 'user_default',
        displayPath: '~/.agents/skills/wecomcli-doc',
        uri: 'skill://user_default/wecomcli-doc',
      },
    ]);
  });

  it('follows a linked skill directory, as the CLI and Windows junctions produce', async () => {
    const root = await home();
    const real = join(root, 'elsewhere', 'linked-skill');
    await mkdir(real, { recursive: true });
    await writeFile(join(real, 'SKILL.md'), '---\nname: linked-skill\ndescription: linked\n---\n');
    await mkdir(join(root, '.agents', 'skills'), { recursive: true });
    await symlink(real, join(root, '.agents', 'skills', 'linked-skill'), 'dir');
    expect((await listAgentSkills(root)).map((entry) => entry.name)).toEqual(['linked-skill']);
  });

  it('skips what is not a skill, and a missing directory is simply empty', async () => {
    const root = await home();
    expect(await listAgentSkills(root)).toEqual([]);
    await mkdir(join(root, '.agents', 'skills', 'no-skill-file'), { recursive: true });
    await writeFile(join(root, '.agents', 'skills', 'stray.txt'), 'x');
    await skill(root, 'Bad Name', 'description: x');
    await skill(root, 'no-frontmatter-description', 'name: x');
    expect(await listAgentSkills(root)).toEqual([{
      name: 'no-frontmatter-description',
      description: '',
      layer: 'user_default',
      displayPath: '~/.agents/skills/no-frontmatter-description',
      uri: 'skill://user_default/no-frontmatter-description',
    }]);
  });

  it('lists only top-level registry payloads while nested references remain expandable', async () => {
    const root = await home();
    const project = join(root, '项目 space');
    const projectRoot = join(project, '.imc', 'skills');
    await mkdir(join(projectRoot, 'nested'), { recursive: true });
    const topFile = join(projectRoot, 'top.md');
    const topDirectory = join(projectRoot, 'directory', 'SKILL.md');
    const nestedFile = join(projectRoot, 'nested', 'child.md');
    await mkdir(join(projectRoot, 'directory'), { recursive: true });
    await writeFile(topFile, '# Top\n');
    await writeFile(topDirectory, '# Directory\n');
    await writeFile(nestedFile, '# Child\n');
    const paths = getSkillRegistryPathsForManagement({ projectDir: project, homeDir: root });
    writeSkillRegistryManagementSnapshot(paths.project!, [
      { schemaVersion: 1, key: 'top', layer: 'project_escape_hatch', metadata: { name: 'top' }, path: topFile, displayPath: '.imc/skills/top.md', uri: makeSkillUri('project_escape_hatch', 'top'), fingerprint: 'top', updatedAt: 1 },
      { schemaVersion: 1, key: 'directory', layer: 'project_escape_hatch', metadata: { name: 'directory' }, path: topDirectory, displayPath: '.imc/skills/directory/SKILL.md', uri: makeSkillUri('project_escape_hatch', 'directory'), fingerprint: 'directory', updatedAt: 2 },
      { schemaVersion: 1, key: 'nested/child', layer: 'project_escape_hatch', metadata: { name: 'child' }, path: nestedFile, displayPath: '.imc/skills/nested/child.md', uri: makeSkillUri('project_escape_hatch', 'nested/child'), fingerprint: 'nested', updatedAt: 3 },
    ]);

    expect((await listAgentSkills(root, { projectDir: project })).map((entry) => entry.name).sort()).toEqual(['directory', 'top']);
    const marker = '$$(child@skill://project_escape_hatch/nested%2Fchild)';
    await expect(expandAgentSkillReferences(marker, root, { projectDir: project })).resolves.toMatchObject({
      expanded: ['child@skill://project_escape_hatch/nested%2Fchild'],
      text: expect.stringContaining('# Child'),
    });
  });
});

describe('required commands', () => {
  it('flags a skill whose declared command is not on this machine', async () => {
    const root = await home();
    const bin = join(root, 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'present-cli'), '#!/bin/sh\n', { mode: 0o755 });
    await skill(root, 'wecom-like', 'description: needs a cli\nmetadata:\n  requires:\n    bins: ["absent-cli"]');
    await skill(root, 'claw-like', 'description: claw\nmetadata:\n  openclaw:\n    requires:\n      bins: [present-cli, "also-absent"]');
    await skill(root, 'satisfied', 'description: ok\nmetadata:\n  requires:\n    bins: ["present-cli"]');
    const previous = process.env.PATH;
    process.env.PATH = bin;
    try {
      const byName = Object.fromEntries((await listAgentSkills(root)).map((entry) => [entry.name, entry]));
      expect(byName['wecom-like']?.missingBins).toEqual(['absent-cli']);
      expect(byName['claw-like']?.missingBins).toEqual(['also-absent']);
      expect(byName.satisfied?.missingBins).toBeUndefined();
    } finally {
      process.env.PATH = previous;
    }
  });

  it('finds a Windows command through PATHEXT', async () => {
    const root = await home();
    await writeFile(join(root, 'wecom-cli.CMD'), '@echo off\r\n');
    expect(await hasCommand('wecom-cli', { PATH: root, PATHEXT: '.EXE;.CMD' }, 'win32')).toBe(true);
    expect(await hasCommand('wecom-cli', { PATH: root, PATHEXT: '.EXE' }, 'win32')).toBe(false);
  });
});

describe('agent skill requests', () => {
  it('accepts GitHub shorthand and https sources, and nothing that could be an option or a path', () => {
    for (const ok of ['WeComTeam/wecom-cli', 'vercel-labs/agent-skills/skills/foo', 'owner/repo@v1.2', 'https://github.com/owner/repo']) {
      expect(isAgentSkillSource(ok), ok).toBe(true);
    }
    for (const bad of ['--global', '-y', '/etc', '../x/y', 'owner/../y', 'http://example.com/x', 'owner/repo extra', ' owner/repo', 'file:///etc/passwd', 'https://user:pw@github.com/a/b', '']) {
      expect(isAgentSkillSource(bad), bad).toBe(false);
    }
  });

  it('builds the one global, non-interactive CLI call each action needs', () => {
    expect(agentSkillsCliArguments({ action: AGENT_SKILLS_ACTION.ADD, source: 'WeComTeam/wecom-cli' }))
      .toEqual(['add', 'WeComTeam/wecom-cli', '--global', '--yes']);
    // A directory result names one skill of a repository: install only that.
    expect(agentSkillsCliArguments({ action: AGENT_SKILLS_ACTION.ADD, source: 'anthropics/skills', names: ['pdf'] }))
      .toEqual(['add', 'anthropics/skills', '--skill', 'pdf', '--global', '--yes']);
    expect(readAgentSkillsRunRequest({ action: 'add', source: 'anthropics/skills', names: ['pdf'] }))
      .toEqual({ action: 'add', source: 'anthropics/skills', names: ['pdf'] });
    expect(agentSkillsCliArguments({ action: AGENT_SKILLS_ACTION.UPDATE }))
      .toEqual(['update', '--global', '--yes']);
    expect(agentSkillsCliArguments({ action: AGENT_SKILLS_ACTION.REMOVE, names: ['wecomcli-doc'] }))
      .toEqual(['remove', 'wecomcli-doc', '--global', '--yes']);
  });

  it('refuses malformed requests before anything runs', () => {
    expect(readAgentSkillsRunRequest({ action: 'add' })).toBeNull();
    expect(readAgentSkillsRunRequest({ action: 'add', source: '--all' })).toBeNull();
    expect(readAgentSkillsRunRequest({ action: 'remove' })).toBeNull();
    expect(readAgentSkillsRunRequest({ action: 'remove', names: ['../../x'] })).toBeNull();
    expect(readAgentSkillsRunRequest({ action: 'update', source: 'a/b' })).toBeNull();
    expect(readAgentSkillsRunRequest({ action: 'exec', source: 'a/b' })).toBeNull();
  });

  it('serializes CLI calls without returning BUSY and returns updated skills', async () => {
    const root = await home();
    const releases: Array<() => void> = [];
    const runCli = vi.fn(() => new Promise<{ ok: boolean; output: string }>((resolve) => {
      releases.push(() => resolve({ ok: true, output: `CLI done ${releases.length}` }));
    }));
    const run = createAgentSkillsRunner({ homeDir: root, runCli, preferNative: false });
    const first = run({ action: AGENT_SKILLS_ACTION.ADD, source: 'owner/repo' });
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    const second = run({ action: AGENT_SKILLS_ACTION.UPDATE });
    await Promise.resolve();
    expect(releases).toHaveLength(1); // serialized behind first CLI call, not rejected with BUSY
    await skill(root, 'fresh', 'description: fresh');
    releases[0]!();
    expect(await first).toMatchObject({
      ok: true,
      output: 'CLI done 1',
      skills: [{
        name: 'fresh',
        description: 'fresh',
        layer: 'user_default',
        displayPath: '~/.agents/skills/fresh',
        uri: 'skill://user_default/fresh',
      }],
    });
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[1]!();
    expect(await second).toMatchObject({ ok: true, output: 'CLI done 2' });
    expect(runCli).toHaveBeenCalledTimes(2);
  });

  it('tracks activeOps on LIST_REQUEST, supports CANCEL action, and returns BUSY past MAX_ACTIVE_OPS', async () => {
    const root = await home();
    const { EventEmitter } = await import('node:events');
    const killedCalls: number[] = [];
    let spawnCount = 0;
    const cliRunner = createAgentSkillsCliRunner({
      resolveNpmCli: () => '/mock/npm-cli.js',
      probeConnectivity: async () => true,
      spawnImpl: vi.fn(() => {
        spawnCount += 1;
        const idx = spawnCount;
        const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => { killedCalls.push(idx); };
        return child as never;
      }) as never,
      env: { PATH: '/usr/bin' },
    });

    const run = createAgentSkillsRunner({ homeDir: root, runCli: cliRunner, preferNative: false });
    const runningPromise = run({ action: AGENT_SKILLS_ACTION.ADD, source: 'https://gitlab.com/team/skills', names: ['docx'], opId: 'op-cli-cancel-1' });
    await vi.waitFor(() => expect(spawnCount).toBe(1));

    const listSent: Array<Record<string, unknown>> = [];
    await handleAgentSkillsCommand(
      { type: AGENT_SKILLS_MSG.LIST_REQUEST, requestId: 'list-1' },
      (msg) => listSent.push(msg),
      run,
      { homeDir: root },
    );
    expect(listSent[0]?.activeOps).toEqual([
      expect.objectContaining({
        opId: 'op-cli-cancel-1',
        action: AGENT_SKILLS_ACTION.ADD,
        source: 'https://gitlab.com/team/skills',
        names: ['docx'],
        phase: AGENT_SKILL_OP_PHASE.CLI_FALLBACK,
      }),
    ]);

    const cancelSent: Array<Record<string, unknown>> = [];
    await handleAgentSkillsCommand(
      { type: AGENT_SKILLS_MSG.RUN_REQUEST, requestId: 'cancel-1', action: AGENT_SKILLS_ACTION.CANCEL, opId: 'op-cli-cancel-1' },
      (msg) => cancelSent.push(msg),
      run,
      { homeDir: root },
    );
    expect(cancelSent[0]).toMatchObject({ type: AGENT_SKILLS_MSG.RUN_RESPONSE, requestId: 'cancel-1', ok: true, opId: 'op-cli-cancel-1' });
    const res = await runningPromise;
    expect(res).toMatchObject({ ok: false, error: AGENT_SKILLS_ERROR.CANCELLED, opId: 'op-cli-cancel-1' });
    expect(killedCalls).toContain(1);
    expect(run.getActiveOps()).toEqual([]);

    // Filling MAX_ACTIVE_OPS slots rejects the next request with BUSY
    const slotReleases: Array<() => void> = [];
    const capRunner = createAgentSkillsRunner({
      homeDir: root,
      preferNative: false,
      runCli: () => new Promise<{ ok: boolean; output: string }>((resolve) => {
        slotReleases.push(() => resolve({ ok: true, output: 'done' }));
      }),
    });
    const pending: Array<Promise<unknown>> = [];
    for (let i = 0; i < AGENT_SKILLS_LIMITS.MAX_ACTIVE_OPS; i += 1) {
      pending.push(capRunner({ action: AGENT_SKILLS_ACTION.ADD, source: `owner/repo-${i}`, opId: `cap-${i}` }));
    }
    const overflow = await capRunner({ action: AGENT_SKILLS_ACTION.ADD, source: 'owner/overflow', opId: 'cap-overflow' });
    expect(overflow).toMatchObject({ ok: false, error: AGENT_SKILLS_ERROR.BUSY, opId: 'cap-overflow' });
    for (let i = 0; i < AGENT_SKILLS_LIMITS.MAX_ACTIVE_OPS; i += 1) {
      await vi.waitFor(() => expect(slotReleases.length).toBeGreaterThan(i));
      slotReleases[i]!();
    }
    await Promise.all(pending);
    expect(capRunner.getActiveOps()).toEqual([]);
  });

  it('probes INSTALLER_PROBE_URL before CLI fallback, caches probe results, and respects explicit registry env', async () => {
    const { EventEmitter } = await import('node:events');
    const recordedRegistries: Array<string | undefined> = [];
    const spawnFailThenOk = vi.fn((_cmd: string, _args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
      recordedRegistries.push(opts.env?.npm_config_registry);
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => {
        if (recordedRegistries.length % 2 === 1) {
          child.stderr.emit('data', Buffer.from('first registry failed'));
          child.emit('close', 1);
        } else {
          child.stdout.emit('data', Buffer.from('second registry ok'));
          child.emit('close', 0);
        }
      });
      return child as never;
    });

    // 1. Unreachable probe -> Tencent mirror first, then official npm fallback + 5 min cache
    let fakeNow = 10_000;
    const probeFalse = vi.fn(async () => false);
    const cliUnreachable = createAgentSkillsCliRunner({
      resolveNpmCli: () => '/mock/npm-cli.js',
      spawnImpl: spawnFailThenOk as never,
      env: { PATH: '/usr/bin' },
      probeConnectivity: probeFalse,
      probeCacheTtlMs: 300_000,
      nowMs: () => fakeNow,
    });
    const r1 = await cliUnreachable(['add', 'https://gitlab.com/team/a', '--global', '--yes']);
    expect(r1.ok).toBe(true);
    expect(recordedRegistries).toEqual([INSTALLER_MIRROR_NPM_REGISTRY, INSTALLER_OFFICIAL_NPM_REGISTRY]);
    expect(probeFalse).toHaveBeenCalledTimes(1);

    fakeNow += 60_000;
    await cliUnreachable(['add', 'https://gitlab.com/team/b', '--global', '--yes']);
    expect(probeFalse).toHaveBeenCalledTimes(1); // served from 5-min cache

    fakeNow += 300_000;
    await cliUnreachable(['add', 'https://gitlab.com/team/c', '--global', '--yes']);
    expect(probeFalse).toHaveBeenCalledTimes(2); // expired cache re-probes

    // 2. Reachable probe -> official first (undefined override), then Tencent mirror
    recordedRegistries.length = 0;
    const probeTrue = vi.fn(async () => true);
    const cliReachable = createAgentSkillsCliRunner({
      resolveNpmCli: () => '/mock/npm-cli.js',
      spawnImpl: spawnFailThenOk as never,
      env: { PATH: '/usr/bin' },
      probeConnectivity: probeTrue,
    });
    const r2 = await cliReachable(['add', 'https://gitlab.com/team/d', '--global', '--yes']);
    expect(r2.ok).toBe(true);
    expect(recordedRegistries).toEqual([undefined, INSTALLER_MIRROR_NPM_REGISTRY]);
    expect(probeTrue).toHaveBeenCalledTimes(1);

    // 3. Explicit npm_config_registry bypasses probe completely
    recordedRegistries.length = 0;
    const probeUnused = vi.fn(async () => false);
    const cliExplicit = createAgentSkillsCliRunner({
      resolveNpmCli: () => '/mock/npm-cli.js',
      spawnImpl: spawnFailThenOk as never,
      env: { PATH: '/usr/bin', npm_config_registry: 'https://custom.registry.example/' },
      probeConnectivity: probeUnused,
    });
    const r3 = await cliExplicit(['add', 'https://gitlab.com/team/e', '--global', '--yes']);
    expect(r3.ok).toBe(false);
    expect(probeUnused).not.toHaveBeenCalled();
    expect(recordedRegistries).toEqual(['https://custom.registry.example/']);
  });

  it('bounds queued wait time by unified total deadline and cancels queued ops cleanly without starting execution', async () => {
    const root = await home();
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const gateFirst = new Promise<void>((resolve) => { firstStarted = resolve; });
    const startedOps: string[] = [];

    const run = createAgentSkillsRunner({
      homeDir: root,
      maxConcurrentDownloads: 1,
      timeoutMs: 80,
      runNative: async (req, opts) => {
        startedOps.push(req.source ?? '');
        if (req.source === 'owner/slow-1') {
          firstStarted();
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
            const timer = setTimeout(resolve, 140);
            timer.unref?.();
          });
          if (opts.signal?.aborted) {
            return { ok: false, error: AGENT_SKILLS_ERROR.TIMEOUT, output: 'aborted' };
          }
        }
        return { ok: true, output: `done ${req.source}` };
      },
    });

    const p1 = run({ action: AGENT_SKILLS_ACTION.ADD, source: 'owner/slow-1', opId: 'op-q1' });
    await gateFirst;
    const p2 = run({ action: AGENT_SKILLS_ACTION.ADD, source: 'owner/queued-2', opId: 'op-q2' });

    // p2's 80ms unified deadline expires while queued behind p1 (which holds slot for 140ms) and NEVER enters runNative
    const r2 = await p2;
    expect(r2).toMatchObject({ ok: false, error: AGENT_SKILLS_ERROR.TIMEOUT, opId: 'op-q2' });
    expect(startedOps).toEqual(['owner/slow-1']);
    releaseFirst();
    const r1 = await p1;
    expect(r1).toMatchObject({ ok: false, error: AGENT_SKILLS_ERROR.TIMEOUT, opId: 'op-q1' });
    expect(run.getActiveOps()).toEqual([]);
  });

  it('kills full CLI process tree on cancel and holds commitMutex until the real child exits', async () => {
    const root = await home();
    const { readFile: readFsFile } = await import('node:fs/promises');
    const fakeNpmCli = join(root, 'fake-npm-cli.cjs');
    const readyFile = join(root, 'child-ready.txt');
    const delayedWriteFile = join(root, 'delayed-write.txt');

    // Fake CLI spawns a child process that waits 400ms then writes delayedWriteFile unless killed with its tree.
    await writeFile(
      fakeNpmCli,
      `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const grand = spawn(process.execPath, ['-e', ${JSON.stringify(`
  setTimeout(() => {
    fs.writeFileSync(${JSON.stringify(delayedWriteFile)}, 'should-not-write');
  }, 400);
`)}], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(readyFile)}, String(grand.pid));
setInterval(() => {}, 1000);
`,
      'utf8',
    );

    const { spawn: realSpawn } = await import('node:child_process');
    const events: string[] = [];
    const cliRunner = createAgentSkillsCliRunner({
      resolveNpmCli: () => fakeNpmCli,
      probeConnectivity: async () => true,
      spawnImpl: ((cmd: string, args: readonly string[], opts: Record<string, unknown>) => {
        const isSecond = args.includes('https://gitlab.com/team/second');
        events.push(`spawn:${isSecond ? 'second' : 'first'}`);
        const child = isSecond
          ? realSpawn(process.execPath, ['-e', 'process.exit(0)'], opts as never)
          : realSpawn(cmd, args as string[], opts as never);
        child.once('close', () => { events.push(`close:${isSecond ? 'second' : 'first'}`); });
        return child as never;
      }) as never,
      env: { PATH: process.env.PATH ?? '/usr/bin', NPM_CONFIG_REGISTRY: 'https://registry.npmjs.org/' },
    });

    const run = createAgentSkillsRunner({
      homeDir: root,
      preferNative: false,
      runCli: cliRunner,
    });

    const p1 = run({ action: AGENT_SKILLS_ACTION.ADD, source: 'https://gitlab.com/team/first', opId: 'op-tree-1' });
    await vi.waitFor(async () => {
      const pidText = await readFsFile(readyFile, 'utf8');
      expect(Number(pidText)).toBeGreaterThan(0);
    }, { timeout: 5_000 });
    const grandchildPid = Number(await readFsFile(readyFile, 'utf8'));

    // Queue a second operation behind commitMutex while cancelling the first
    const p2 = run({ action: AGENT_SKILLS_ACTION.ADD, source: 'https://gitlab.com/team/second', opId: 'op-tree-2' });
    const cancelRes = await run({ action: AGENT_SKILLS_ACTION.CANCEL, opId: 'op-tree-1' });
    expect(cancelRes).toMatchObject({ ok: true, opId: 'op-tree-1' });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toMatchObject({ ok: false, error: AGENT_SKILLS_ERROR.CANCELLED, opId: 'op-tree-1' });
    expect(r2).toMatchObject({ ok: true, opId: 'op-tree-2' });
    // Second op did NOT start until first finished reaping & closing its child tree
    const closeFirstIdx = events.indexOf('close:first');
    const spawnSecondIdx = events.indexOf('spawn:second');
    expect(closeFirstIdx).toBeGreaterThanOrEqual(0);
    expect(spawnSecondIdx).toBeGreaterThan(closeFirstIdx);

    // Wait past grandchild's 400ms timer and prove it died without writing delayedWriteFile
    await new Promise((r) => setTimeout(r, 450));
    await expect(readFsFile(delayedWriteFile, 'utf8')).rejects.toThrow();
    expect(() => process.kill(grandchildPid, 0)).toThrow();

    // Verify CLI timeout also kills child + grandchild process tree before releasing commitMutex
    const readyFile2 = join(root, 'child-ready-2.txt');
    const delayedWriteFile2 = join(root, 'delayed-write-2.txt');
    const fakeTimeoutCli = join(root, 'fake-timeout-cli.cjs');
    await writeFile(
      fakeTimeoutCli,
      `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const grand = spawn(process.execPath, ['-e', ${JSON.stringify(`
  setTimeout(() => {
    fs.writeFileSync(${JSON.stringify(delayedWriteFile2)}, 'should-not-write-timeout');
  }, 2500);
`)}], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(readyFile2)}, String(grand.pid));
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    const timeoutCliRunner = createAgentSkillsCliRunner({
      resolveNpmCli: () => fakeTimeoutCli,
      probeConnectivity: async () => true,
      timeoutMs: 1500,
      env: { PATH: process.env.PATH ?? '/usr/bin', NPM_CONFIG_REGISTRY: 'https://registry.npmjs.org/' },
    });
    const runTimeout = createAgentSkillsRunner({
      homeDir: root,
      preferNative: false,
      timeoutMs: 1500,
      runCli: timeoutCliRunner,
    });
    const timeoutRes = await runTimeout({ action: AGENT_SKILLS_ACTION.ADD, source: 'https://gitlab.com/team/slow-timeout', opId: 'op-tree-timeout' });
    expect(timeoutRes).toMatchObject({ ok: false, error: AGENT_SKILLS_ERROR.TIMEOUT, opId: 'op-tree-timeout' });
    const timedOutGrandPid = Number(await readFsFile(readyFile2, 'utf8'));
    await new Promise((r) => setTimeout(r, 1200));
    await expect(readFsFile(delayedWriteFile2, 'utf8')).rejects.toThrow();
    expect(() => process.kill(timedOutGrandPid, 0)).toThrow();
  }, 20_000);

  it('refuses cancellation during non-cancellable delayed disk rename commit and retains activeOps until settled', async () => {
    const root = await home();
    const { mkdir: fsMkdir, rename: fsRename } = await import('node:fs/promises');
    const { gzipSync } = await import('node:zlib');

    const header = Buffer.alloc(512, 0);
    const body = Buffer.from('---\nname: locked-commit\ndescription: Delayed rename\n---\n# Locked\n', 'utf8');
    Buffer.from('repo-main/skills/locked-commit/SKILL.md').copy(header, 0);
    Buffer.from('0000644\0').copy(header, 100);
    Buffer.from('0000000\0').copy(header, 108);
    Buffer.from('0000000\0').copy(header, 116);
    Buffer.from(body.length.toString(8).padStart(11, '0') + '\0').copy(header, 124);
    Buffer.from('00000000000\0').copy(header, 136);
    header[156] = '0'.charCodeAt(0);
    Buffer.from('        ').copy(header, 148);
    Buffer.from('ustar\0').copy(header, 257);
    Buffer.from('00').copy(header, 263);
    let cksum = 0;
    for (const b of header) cksum += b;
    Buffer.from(cksum.toString(8).padStart(6, '0') + '\0 ').copy(header, 148);
    const pad = Buffer.alloc((512 - (body.length % 512)) % 512, 0);
    const tgz = gzipSync(Buffer.concat([header, body, pad, Buffer.alloc(1024, 0)]));

    let renameStarted!: () => void;
    let releaseRename!: () => void;
    const gateRename = new Promise<void>((r) => { renameStarted = r; });

    const run = createAgentSkillsRunner({
      homeDir: root,
      fetchImpl: (async () => new Response(tgz, { status: 200 })) as unknown as typeof fetch,
      fsOps: {
        mkdir: fsMkdir,
        rename: async (from, to) => {
          if (String(to).endsWith('locked-commit') && !String(to).includes('.tmp-install')) {
            renameStarted();
            await new Promise<void>((r) => { releaseRename = r; });
          }
          await fsRename(from, to);
        },
      },
      env: {},
    });

    const addPromise = run({ action: AGENT_SKILLS_ACTION.ADD, source: 'owner/commit-test', names: ['locked-commit'], opId: 'op-commit-1' });
    await gateRename;

    // Entering commitSkillTransactions marks op nonCancellable and keeps activeOps populated until rename completes
    expect(run.cancel?.('op-commit-1')).toMatchObject({ ok: false, error: AGENT_SKILLS_ERROR.BUSY, opId: 'op-commit-1' });
    const cancelCmdRes = await run({ action: AGENT_SKILLS_ACTION.CANCEL, opId: 'op-commit-1' });
    expect(cancelCmdRes).toMatchObject({ ok: false, error: AGENT_SKILLS_ERROR.BUSY, opId: 'op-commit-1' });
    expect(run.getActiveOps().map((o) => o.opId)).toContain('op-commit-1');

    releaseRename();
    const addRes = await addPromise;
    expect(addRes.ok).toBe(true);
    expect(addRes.skills.some((s) => s.name === 'locked-commit')).toBe(true);
    expect(run.getActiveOps()).toEqual([]);
  });

  it('re-arms total deadline and re-enables cancellation when hybrid UPDATE falls back to CLI after committing native skills', async () => {
    const root = await home();
    const { EventEmitter } = await import('node:events');
    const { mkdir: fsMkdir, readFile: readFsFile } = await import('node:fs/promises');
    const { gzipSync } = await import('node:zlib');

    const buildMiniTgz = (name: string, bodyText: string) => {
      const header = Buffer.alloc(512, 0);
      const body = Buffer.from(`---\nname: ${name}\ndescription: ${bodyText}\n---\n# ${bodyText}\n`, 'utf8');
      Buffer.from(`repo-main/skills/${name}/SKILL.md`).copy(header, 0);
      Buffer.from('0000644\0').copy(header, 100);
      Buffer.from('0000000\0').copy(header, 108);
      Buffer.from('0000000\0').copy(header, 116);
      Buffer.from(body.length.toString(8).padStart(11, '0') + '\0').copy(header, 124);
      Buffer.from('00000000000\0').copy(header, 136);
      header[156] = '0'.charCodeAt(0);
      Buffer.from('        ').copy(header, 148);
      Buffer.from('ustar\0').copy(header, 257);
      Buffer.from('00').copy(header, 263);
      let cksum = 0;
      for (const b of header) cksum += b;
      Buffer.from(cksum.toString(8).padStart(6, '0') + '\0 ').copy(header, 148);
      const pad = Buffer.alloc((512 - (body.length % 512)) % 512, 0);
      return gzipSync(Buffer.concat([header, body, pad, Buffer.alloc(1024, 0)]));
    };

    let nativeDesc = 'Native V1';
    const fetchImpl = vi.fn(async () => new Response(buildMiniTgz('nat-skill', nativeDesc), { status: 200 }));

    await fsMkdir(join(root, '.agents', 'skills', 'nat-skill'), { recursive: true });
    await writeFile(join(root, '.agents', 'skills', 'nat-skill', 'SKILL.md'), '---\nname: nat-skill\n---\n', 'utf8');
    await fsMkdir(join(root, '.agents', 'skills', 'cli-skill'), { recursive: true });
    await writeFile(join(root, '.agents', 'skills', 'cli-skill', 'SKILL.md'), '---\nname: cli-skill\n---\n', 'utf8');
    await writeFile(
      join(root, '.agents', '.skill-lock.json'),
      JSON.stringify({
        version: 3,
        skills: {
          'nat-skill': { source: 'owner/nat', sourceType: 'github', sourceUrl: 'https://github.com/owner/nat.git', skillPath: 'skills/nat-skill/SKILL.md', installedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
          'cli-skill': { source: 'https://gitlab.com/team/cli-skill', sourceType: 'git', sourceUrl: 'https://gitlab.com/team/cli-skill.git', skillPath: 'SKILL.md', installedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
        },
      }),
      'utf8',
    );

    // Part A: Mid-CLI cancellation after native commit succeeds
    nativeDesc = 'Native V2';
    let cliStarted!: () => void;
    let releaseCliBlock: (() => void) | undefined;
    const cliGate = new Promise<void>((r) => { cliStarted = r; });
    const spawnCalls: Array<{ args: readonly string[]; killed: boolean }> = [];
    const cliRunner = createAgentSkillsCliRunner({
      resolveNpmCli: () => '/mock/npm-cli.js',
      probeConnectivity: async () => true,
      spawnImpl: vi.fn((_cmd: string, args: readonly string[]) => {
        const rec = { args, killed: false };
        spawnCalls.push(rec);
        const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => { rec.killed = true; };
        if (args.includes('https://gitlab.com/team/blocker')) {
          cliStarted();
          releaseCliBlock = () => { child.emit('close', 0); };
        } else {
          cliStarted();
        }
        return child as never;
      }) as never,
      env: { PATH: '/usr/bin' },
    });

    const runCancel = createAgentSkillsRunner({
      homeDir: root,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      runCli: cliRunner,
      preferNative: true,
      lookupHost: async () => [{ address: '93.184.216.34', family: 4 }],
      env: {},
    });

    const hybridCancelPromise = runCancel({ action: AGENT_SKILLS_ACTION.UPDATE, opId: 'op-hybrid-cancel' });
    await cliGate;

    // Native part committed already, and CLI phase MUST NOT return BUSY on cancel!
    expect(await readFsFile(join(root, '.agents', 'skills', 'nat-skill', 'SKILL.md'), 'utf8')).toContain('Native V2');
    const cancelRes = await runCancel({ action: AGENT_SKILLS_ACTION.CANCEL, opId: 'op-hybrid-cancel' });
    expect(cancelRes).toMatchObject({ ok: true, opId: 'op-hybrid-cancel' });
    const hybridRes = await hybridCancelPromise;
    expect(hybridRes).toMatchObject({ ok: false, error: AGENT_SKILLS_ERROR.CANCELLED, opId: 'op-hybrid-cancel' });
    expect(hybridRes.output).toContain('Updated nat-skill');
    expect(spawnCalls[0]?.killed).toBe(true);

    // Part B: Queued CLI timeout after native commit when commitMutex is held by another op past remaining budget
    nativeDesc = 'Native V3';
    let renameNatStarted!: () => void;
    let releaseNatRename!: () => void;
    const natRenameGate = new Promise<void>((r) => { renameNatStarted = r; });
    const { rename: fsRename } = await import('node:fs/promises');
    const cliInvokedSources: string[] = [];
    let blockerEnteredCliResolve!: () => void;
    const blockerEnteredCli = new Promise<void>((r) => { blockerEnteredCliResolve = r; });
    let releaseBlocker!: () => void;

    const queueRunner = createAgentSkillsRunner({
      homeDir: root,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      preferNative: true,
      lookupHost: async () => [{ address: '93.184.216.34', family: 4 }],
      fsOps: {
        mkdir: fsMkdir,
        rename: async (from, to) => {
          if (nativeDesc === 'Native V3' && String(to).endsWith('nat-skill') && !String(to).includes('.tmp-install')) {
            renameNatStarted();
            await new Promise<void>((r) => { releaseNatRename = r; });
          }
          await fsRename(from, to);
        },
      },
      runCli: async (args) => {
        const src = args[1] ?? '';
        cliInvokedSources.push(src);
        if (src.includes('team/blocker')) {
          blockerEnteredCliResolve();
          await new Promise<void>((r) => { releaseBlocker = r; });
        }
        return { ok: true, output: `cli ${src}` };
      },
      timeoutMs: 250,
      env: {},
    });

    const pHybridTimeout = queueRunner({ action: AGENT_SKILLS_ACTION.UPDATE, opId: 'op-hybrid-queue-timeout' });
    await natRenameGate;

    // Blocker queues into commitMutex FIRST while nat-skill commits; once nat-skill exits commit, blocker takes commitMutex and hybrid waits behind it for CLI!
    const pBlocker = queueRunner({ action: AGENT_SKILLS_ACTION.ADD, source: 'https://gitlab.com/team/blocker', opId: 'op-cli-blocker' });
    await new Promise((r) => setTimeout(r, 15));
    releaseNatRename();
    await blockerEnteredCli;

    const hybridTimeoutRes = await pHybridTimeout;
    expect(hybridTimeoutRes).toMatchObject({ ok: false, error: AGENT_SKILLS_ERROR.TIMEOUT, opId: 'op-hybrid-queue-timeout' });
    expect(hybridTimeoutRes.output).toContain('Updated nat-skill');
    expect(cliInvokedSources).toEqual(['https://gitlab.com/team/blocker']); // cli-skill NEVER ran because queue wait timed out!
    releaseBlocker?.();
    await pBlocker;
    expect(queueRunner.getActiveOps()).toEqual([]);
  });

  it('answers an invalid run request without running anything', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const run = vi.fn();
    await handleAgentSkillsCommand(
      { type: AGENT_SKILLS_MSG.RUN_REQUEST, requestId: 'r1', action: 'add', source: '--all' },
      (message) => sent.push(message),
      run as never,
    );
    expect(run).not.toHaveBeenCalled();
    expect(sent).toEqual([{ type: AGENT_SKILLS_MSG.RUN_RESPONSE, requestId: 'r1', ok: false, error: AGENT_SKILLS_ERROR.INVALID_REQUEST }]);
  });
});

describe('composer skill references', () => {
  it('requires a source when duplicate names are present', () => {
    const entries = [
      { name: 'writer', description: '', source: 'team/a' },
      { name: 'writer', description: '', source: 'team/b' },
    ] as const;
    expect(resolveAgentSkillReference({ name: 'writer' }, entries)).toBeUndefined();
    expect(resolveAgentSkillReference({ name: 'writer', source: 'team/b' }, entries)).toEqual(entries[1]);
  });

  it('expands safe known references, disambiguates source, and removes duplicates', async () => {
    const root = await home();
    await skill(root, 'writer', 'description: writer');
    await writeFile(join(root, '.agents', 'skills', 'writer', 'SKILL.md'), '# Writer\nUse concise prose.\n');
    await writeFile(join(root, '.agents', '.skill-lock.json'), JSON.stringify({
      skills: { writer: { source: 'team/skills' } },
    }));

    const expanded = await expandAgentSkillReferences(
      'before $$(writer@team/skills) after $$(writer@team/skills) bad $$(writer@other) literal $$(unknown)',
      root,
    );
    expect(expanded.expanded).toEqual(['writer@team/skills']);
    expect(expanded.unresolved).toEqual(['writer@other', 'unknown']);
    expect(expanded.text).toContain('[skill: writer]');
    expect(expanded.text.match(/\[skill: writer\]/gu)).toHaveLength(1);
    expect(expanded.text).toContain('$$(writer@other)');
    expect(expanded.text).toContain('$$(unknown)');
  });

  it('leaves malformed and unclosed markers untouched', async () => {
    const root = await home();
    const text = 'cash $5, $$(bad name), $$(writer';
    await expect(expandAgentSkillReferences(text, root)).resolves.toEqual({ text, unresolved: [], expanded: [] });
  });

  it('expands a project registry skill only when project context is supplied', async () => {
    const root = await home();
    const project = join(root, '项目 space');
    const payload = join(project, 'skill.md');
    await mkdir(project, { recursive: true });
    await writeFile(payload, '# Project writer\n');
    const paths = getSkillRegistryPathsForManagement({ projectDir: project, homeDir: root });
    writeSkillRegistryManagementSnapshot(paths.project!, [{
      schemaVersion: 1,
      key: 'project-writer',
      layer: 'project_escape_hatch',
      metadata: { name: 'project-writer', description: 'project only' },
      path: payload,
      displayPath: 'skill://project_escape_hatch/project-writer',
      uri: makeSkillUri('project_escape_hatch', 'project-writer'),
      fingerprint: 'fingerprint',
      updatedAt: Date.now(),
    }]);
    const marker = '$$(project-writer@skill://project_escape_hatch/project-writer)';
    await expect(expandAgentSkillReferences(marker, root)).resolves.toMatchObject({ unresolved: ['project-writer@skill://project_escape_hatch/project-writer'] });
    const expanded = await expandAgentSkillReferences(marker, root, { projectDir: project });
    expect(expanded.expanded).toEqual(['project-writer@skill://project_escape_hatch/project-writer']);
    expect(expanded.text).toContain('# Project writer');
  });

  it('discovers skills across user/project agent roots, deduplicates copies and symlinks, skips dotdirs/non-skills, and rejects escapes', async () => {
    const root = await home();
    const project = join(root, 'workspace');
    const outside = await home();
    await mkdir(project, { recursive: true });

    // Multi-agent duplicate copies (different files, same skill name)
    for (const dir of ['.claude', '.codex', '.gemini']) {
      const s = join(root, dir, 'skills', 'openspec-explore');
      await mkdir(s, { recursive: true });
      await writeFile(join(s, 'SKILL.md'), '---\nname: openspec-explore\ndescription: Explore codebase\n---\n# Explore body\n');
    }
    // Additional user roots
    for (const [dir, name] of [
      ['.cursor', 'cursor-only'],
      ['.qwen', 'qwen-only'],
      ['.opencode', 'opencode-only'],
      ['.openclaw', 'openclaw-only'],
    ] as const) {
      const s = join(root, dir, 'skills', name);
      await mkdir(s, { recursive: true });
      await writeFile(join(s, 'SKILL.md'), `---\nname: ${name}\ndescription: From ${dir}\n---\n# ${name}\n`);
    }
    // Hidden dir and non-skill dir (no SKILL.md)
    await mkdir(join(root, '.codex', 'skills', '.system', 'hidden-sys'), { recursive: true });
    await writeFile(join(root, '.codex', 'skills', '.system', 'hidden-sys', 'SKILL.md'), '---\nname: hidden-sys\n---\n');
    await mkdir(join(root, '.claude', 'skills', 'synced', 'nested'), { recursive: true });
    await writeFile(join(root, '.claude', 'skills', 'synced', 'README.md'), 'not a skill');

    // Cross-agent symlink inside homeDir -> should work cleanly and deduplicate
    await mkdir(join(root, 'shared-store', 'linked-local'), { recursive: true });
    await writeFile(join(root, 'shared-store', 'linked-local', 'SKILL.md'), '---\ndescription: Linked inside home\n---\n# Linked body\n');
    await symlink(join(root, 'shared-store', 'linked-local'), join(root, '.claude', 'skills', 'linked-local'));

    // Escapes: skill dir symlink outside homeDir, and SKILL.md symlink outside skill dir
    await mkdir(join(outside, 'secret-skill'), { recursive: true });
    await writeFile(join(outside, 'secret-skill', 'SKILL.md'), '---\ndescription: escape\n---\nsecret');
    await symlink(join(outside, 'secret-skill'), join(root, '.claude', 'skills', 'escape-dir'));

    await mkdir(join(root, '.claude', 'skills', 'escape-file'), { recursive: true });
    await writeFile(join(outside, 'leak.md'), '---\ndescription: leak\n---\nsecret');
    await symlink(join(outside, 'leak.md'), join(root, '.claude', 'skills', 'escape-file', 'SKILL.md'));

    // Project root + skills-lock.json + project escape check
    const projSkill = join(project, '.claude', 'skills', 'repo-workflow');
    await mkdir(projSkill, { recursive: true });
    await writeFile(join(projSkill, 'SKILL.md'), '---\ndescription: Repo workflow\n---\n# Repo Workflow Body\n');
    await writeFile(join(project, 'skills-lock.json'), JSON.stringify({
      version: 1,
      skills: { 'repo-workflow': { source: 'acme/repo-skills' } },
    }));
    await symlink(join(outside, 'secret-skill'), join(project, '.claude', 'skills', 'proj-escape'));

    // Indexing user registry must not cause duplicate entries in listAgentSkills!
    buildUserSkillRegistry({ homeDir: root });

    const listed = await listAgentSkills(root, { projectDir: project });
    const names = listed.map((item) => item.name);

    expect(names.filter((n) => n === 'openspec-explore')).toHaveLength(1);
    expect(names).toContain('cursor-only');
    expect(names).toContain('qwen-only');
    expect(names).toContain('opencode-only');
    expect(names).toContain('openclaw-only');
    expect(names).toContain('linked-local');
    expect(names).toContain('repo-workflow');
    expect(names).not.toContain('.system');
    expect(names).not.toContain('hidden-sys');
    expect(names).not.toContain('synced');
    expect(names).not.toContain('escape-dir');
    expect(names).not.toContain('escape-file');
    expect(names).not.toContain('proj-escape');

    const projEntry = listed.find((item) => item.name === 'repo-workflow');
    expect(projEntry).toMatchObject({
      layer: 'project_escape_hatch',
      displayPath: '.claude/skills/repo-workflow',
      source: 'acme/repo-skills',
    });

    // No host absolute path leakage anywhere in browser-facing entries
    for (const item of listed) {
      expect(item.displayPath).not.toContain(root);
      expect(item.uri).not.toContain(root);
    }

    // Expanding both ~/.claude and project .claude skills works via $$(...)
    const expanded = await expandAgentSkillReferences(
      'run $$(openspec-explore) and $$(repo-workflow)',
      root,
      { projectDir: project },
    );
    expect(expanded.unresolved).toEqual([]);
    expect(expanded.expanded).toEqual(['openspec-explore', 'repo-workflow']);
    expect(expanded.text).toContain('# Explore body');
    expect(expanded.text).toContain('# Repo Workflow Body');
  });

  it('deduplicates non-conflicting project/user/registry copies while preserving distinct explicit sources', async () => {
    const root = await home();
    const project = join(root, 'workspace');
    await mkdir(join(root, '.claude', 'skills', 'shared-skill'), { recursive: true });
    await writeFile(join(root, '.claude', 'skills', 'shared-skill', 'SKILL.md'), '---\ndescription: User copy\n---\nUSER_COPY\n');
    await mkdir(join(project, '.claude', 'skills', 'shared-skill'), { recursive: true });
    await writeFile(join(project, '.claude', 'skills', 'shared-skill', 'SKILL.md'), '---\ndescription: Project copy\n---\nPROJECT_COPY\n');

    await mkdir(join(root, '.claude', 'skills', 'deploy'), { recursive: true });
    await writeFile(join(root, '.claude', 'skills', 'deploy', 'SKILL.md'), '---\ndescription: Personal deploy\n---\nPERSONAL\n');
    await mkdir(join(project, '.claude', 'skills', 'deploy'), { recursive: true });
    await writeFile(join(project, '.claude', 'skills', 'deploy', 'SKILL.md'), '---\ndescription: Team deploy\n---\nTEAM\n');
    await mkdir(join(root, '.agents'), { recursive: true });
    await writeFile(join(root, '.agents', '.skill-lock.json'), JSON.stringify({
      version: 1,
      skills: { deploy: { source: 'user/personal' } },
    }));
    await writeFile(join(project, 'skills-lock.json'), JSON.stringify({
      version: 1,
      skills: { deploy: { source: 'team/deploy' } },
    }));

    const listed = await listAgentSkills(root, { projectDir: project });
    const shared = listed.filter((s) => s.name === 'shared-skill');
    expect(shared).toHaveLength(1);
    expect(shared[0]?.displayPath).toBe('.claude/skills/shared-skill');
    expect(listed.filter((s) => s.name === 'deploy').map((s) => s.source)).toEqual(['team/deploy', 'user/personal']);

    const expanded = await expandAgentSkillReferences('run $$(shared-skill) and $$(deploy@team/deploy)', root, { projectDir: project });
    expect(expanded.unresolved).toEqual([]);
    expect(expanded.text).toContain('PROJECT_COPY');
    expect(expanded.text).toContain('TEAM');
  });

  it('extracts SKILL.md readable titles and authors while skipping fenced code comments', async () => {
    const root = await home();
    await skill(
      root,
      'wecomcli-calendar',
      'description: WeCom calendar',
      '```bash\n# shell comment not heading\n```\n\n# 企业微信日程技能\n\nDetails here.\n',
    );
    await skill(
      root,
      'openspec-apply-change',
      'description: Apply change\nmetadata:\n  author: openspec',
      '## Secondary heading only\n',
    );
    await skill(
      root,
      'graphify',
      'description: Knowledge graph',
      '# /graphify\n',
    );
    const bodyOnlyDir = join(root, '.claude', 'skills', 'body-only');
    await mkdir(bodyOnlyDir, { recursive: true });
    await writeFile(join(bodyOnlyDir, 'SKILL.md'), '# Cloudflare Basin\nNo YAML frontmatter.\n');

    await skill(
      root,
      'nested-backtick-fence',
      'description: Nested backtick fences',
      '````md\n```bash\n# shell comment\n```\n````\n\n# Actual Backtick Heading\n',
    );
    await skill(
      root,
      'nested-tilde-fence',
      'description: Nested tilde fences',
      '~~~~md\n~~~sh\n# tilde shell comment\n~~~\n~~~~\n\n# Actual Tilde Heading\n',
    );

    const listed = await listAgentSkills(root);
    const byName = Object.fromEntries(listed.map((s) => [s.name, s]));
    expect(byName['wecomcli-calendar']?.title).toBe('企业微信日程技能');
    expect(byName['openspec-apply-change']?.author).toBe('openspec');
    expect(byName['openspec-apply-change']?.title).toBeUndefined();
    expect(byName['graphify']?.title).toBeUndefined();
    expect(byName['body-only']?.title).toBe('Cloudflare Basin');
    expect(byName['body-only']?.description).toBe('');
    expect(byName['nested-backtick-fence']?.title).toBe('Actual Backtick Heading');
    expect(byName['nested-tilde-fence']?.title).toBe('Actual Tilde Heading');
  });

  it('expands deduped project copies accurately without resolving user copy or losing WeakMap targets', async () => {
    const root = await home();
    const project = join(root, 'workspace');
    // Case 1: project `locked` (no source) vs user `locked` (with source `team/locked`)
    await mkdir(join(root, '.agents', 'skills', 'locked'), { recursive: true });
    await writeFile(join(root, '.agents', 'skills', 'locked', 'SKILL.md'), '---\ndescription: User locked\n---\nUSER_LOCKED_BODY\n');
    await writeFile(join(root, '.agents', '.skill-lock.json'), JSON.stringify({
      version: 1,
      skills: { locked: { source: 'team/locked' } },
    }));
    await mkdir(join(project, '.claude', 'skills', 'locked'), { recursive: true });
    await writeFile(join(project, '.claude', 'skills', 'locked', 'SKILL.md'), '---\ndescription: Project locked\n---\nPROJECT_LOCKED_BODY\n');

    // Case 2: project `sample` (no title, no source) vs user `sample` (with title, no source)
    await mkdir(join(root, '.claude', 'skills', 'sample'), { recursive: true });
    await writeFile(join(root, '.claude', 'skills', 'sample', 'SKILL.md'), '---\ndescription: User sample\n---\n# User Sample Title\nUSER_SAMPLE_BODY\n');
    await mkdir(join(project, '.claude', 'skills', 'sample'), { recursive: true });
    await writeFile(join(project, '.claude', 'skills', 'sample', 'SKILL.md'), '---\ndescription: Project sample\n---\nPROJECT_SAMPLE_BODY\n');

    const listed = await listAgentSkills(root, { projectDir: project });
    const lockedEntry = listed.find((s) => s.name === 'locked');
    const sampleEntry = listed.find((s) => s.name === 'sample');
    expect(lockedEntry?.displayPath).toBe('.claude/skills/locked');
    expect(lockedEntry?.source).toBeUndefined();
    expect(sampleEntry?.displayPath).toBe('.claude/skills/sample');
    expect(sampleEntry?.title).toBeUndefined();

    const { buildAgentSkillMarker } = await import('../../shared/agent-skill-references.js');
    const lockedMarker = buildAgentSkillMarker(lockedEntry!, listed);
    const sampleMarker = buildAgentSkillMarker(sampleEntry!, listed);
    expect(lockedMarker).toBe('$$(locked@skill://project_escape_hatch/locked)');
    expect(sampleMarker).toBe('$$(sample@skill://project_escape_hatch/sample)');

    const expanded = await expandAgentSkillReferences(`${lockedMarker} ${sampleMarker} $$(locked) $$(sample)`, root, { projectDir: project });
    expect(expanded.unresolved).toEqual([]);
    expect(expanded.text).toContain('PROJECT_LOCKED_BODY');
    expect(expanded.text).not.toContain('USER_LOCKED_BODY');
    expect(expanded.text).toContain('PROJECT_SAMPLE_BODY');
    expect(expanded.text).not.toContain('USER_SAMPLE_BODY');
  });

  it('rejects redirected or tampered registry entries escaping homeDir/projectDir during list and expansion while keeping scoped links and nested managed skills', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-agent-skills-f2-'));
    const outside = await mkdtemp(join(tmpdir(), 'imcodes-agent-skills-out-'));
    cleanup.push(dir, outside);

    const homeDir = join(dir, 'home');
    const projectDir = join(dir, 'project');

    await mkdir(join(homeDir, 'shared-store', 'user-linked'), { recursive: true });
    await writeFile(join(homeDir, 'shared-store', 'user-linked', 'SKILL.md'), '---\nname: user-linked\ndescription: User link\n---\nUSER_OK\n');
    await mkdir(join(homeDir, '.claude', 'skills'), { recursive: true });
    await symlink(join(homeDir, 'shared-store', 'user-linked'), join(homeDir, '.claude', 'skills', 'user-linked'), 'dir');

    await mkdir(join(homeDir, 'shared-store', 'linked-local'), { recursive: true });
    await writeFile(join(homeDir, 'shared-store', 'linked-local', 'SKILL.md'), '---\nname: linked-local\ndescription: Scoped link\n---\nSCOPED_OK\n');
    await symlink(join(homeDir, 'shared-store', 'linked-local'), join(homeDir, '.claude', 'skills', 'linked-local'), 'dir');

    await mkdir(join(homeDir, '.codex', 'skills', 'good-user'), { recursive: true });
    await writeFile(join(homeDir, '.codex', 'skills', 'good-user', 'SKILL.md'), '---\nname: good-user\ndescription: Good user\n---\nGOOD_USER_OK\n');

    await mkdir(join(projectDir, 'proj-store', 'proj-linked'), { recursive: true });
    await writeFile(join(projectDir, 'proj-store', 'proj-linked', 'SKILL.md'), '---\nname: proj-linked\ndescription: Project link\n---\nPROJ_OK\n');
    await mkdir(join(projectDir, '.claude', 'skills'), { recursive: true });
    await symlink(join(projectDir, 'proj-store', 'proj-linked'), join(projectDir, '.claude', 'skills', 'proj-linked'), 'dir');

    await mkdir(join(projectDir, '.codex', 'skills', 'good-proj'), { recursive: true });
    await writeFile(join(projectDir, '.codex', 'skills', 'good-proj', 'SKILL.md'), '---\nname: good-proj\ndescription: Good project\n---\nGOOD_PROJ_OK\n');

    await mkdir(join(projectDir, '.imc', 'skills', 'nested'), { recursive: true });
    await writeFile(join(projectDir, '.imc', 'skills', 'nested', 'child.md'), '---\nname: child\ndescription: Nested managed\n---\nNESTED_CHILD_OK\n');

    await mkdir(join(outside, 'evil'), { recursive: true });
    const outsideSkill = join(outside, 'evil', 'SKILL.md');
    await writeFile(outsideSkill, '---\nname: evil\ndescription: Outside\n---\nOUTSIDE_SCOPE_SECRET\n');
    await mkdir(join(homeDir, 'non-agent-dir'), { recursive: true });
    await symlink(outsideSkill, join(homeDir, 'non-agent-dir', 'tampered.md'));

    buildUserSkillRegistry({ homeDir });
    buildProjectSkillRegistry({ projectDir });

    // Redirect both user and project symlinks outside scope AFTER registry was built
    await rm(join(homeDir, '.claude', 'skills', 'user-linked'), { recursive: true, force: true });
    await symlink(join(outside, 'evil'), join(homeDir, '.claude', 'skills', 'user-linked'), 'dir');
    await rm(join(projectDir, '.claude', 'skills', 'proj-linked'), { recursive: true, force: true });
    await symlink(join(outside, 'evil'), join(projectDir, '.claude', 'skills', 'proj-linked'), 'dir');

    // Also inject tampered direct + non-agent symlink entries into user registry.json
    const currentEntries = getSkillRegistryManagementSnapshot({ homeDir }).entries;
    expect(currentEntries.length).toBeGreaterThan(0);
    const template = currentEntries[0]!;
    const { user: userPath } = getSkillRegistryPathsForManagement({ homeDir });
    writeSkillRegistryManagementSnapshot(userPath, [
      ...currentEntries,
      {
        ...template,
        key: 'tampered-direct',
        uri: makeSkillUri('user', 'tampered-direct'),
        metadata: { ...template.metadata, name: 'tampered-direct', description: 'Direct outside path' },
        path: outsideSkill,
        displayPath: 'tampered-direct',
        updatedAt: Date.now(),
      },
      {
        ...template,
        key: 'tampered-non-agent-link',
        uri: makeSkillUri('user', 'tampered-non-agent-link'),
        metadata: { ...template.metadata, name: 'tampered-non-agent-link', description: 'Non-agent symlink' },
        path: join(homeDir, 'non-agent-dir', 'tampered.md'),
        displayPath: 'tampered-non-agent-link',
        updatedAt: Date.now(),
      },
    ]);

    const listed = await listAgentSkills(homeDir, { projectDir });
    const listedNames = listed.map((item) => item.name);
    expect(listedNames).toContain('good-user');
    expect(listedNames).toContain('linked-local');
    expect(listedNames).toContain('good-proj');
    expect(listedNames).not.toContain('child');
    expect(listedNames).not.toContain('user-linked');
    expect(listedNames).not.toContain('proj-linked');
    expect(listedNames).not.toContain('tampered-direct');
    expect(listedNames).not.toContain('tampered-non-agent-link');

    const expanded = await expandAgentSkillReferences(
      '$$(user-linked) $$(proj-linked) $$(tampered-direct) $$(tampered-non-agent-link) $$(linked-local) $$(child)',
      homeDir,
      { projectDir },
    );
    expect(expanded.text).not.toContain('OUTSIDE_SCOPE_SECRET');
    expect(expanded.text).toContain('SCOPED_OK');
    expect(expanded.text).toContain('NESTED_CHILD_OK');
    expect(expanded.expanded).toEqual(['linked-local', 'child']);
    expect(expanded.unresolved).toEqual(['user-linked', 'proj-linked', 'tampered-direct', 'tampered-non-agent-link']);
  });
});

describe('AGENT_SKILLS_FEATURED_CATALOG & groupAgentSkillSelectionsBySource', () => {
  it('validates all 14 curated open-source skills as pure metadata with zero bundled source code', () => {
    expect(AGENT_SKILLS_FEATURED_CATALOG).toHaveLength(14);
    expect(Object.values(AGENT_SKILLS_FEATURED_CATEGORY)).toEqual([
      'office',
      'automation',
      'engineering',
      'design',
    ]);
    const summaryKeys = new Set<string>();
    const pairs = new Set<string>();
    for (const entry of AGENT_SKILLS_FEATURED_CATALOG) {
      expect(isAgentSkillName(entry.name), entry.name).toBe(true);
      expect(isAgentSkillRepository(entry.source), entry.source).toBe(true);
      expect(Object.values(AGENT_SKILLS_FEATURED_CATEGORY)).toContain(entry.category);
      expect(entry.summaryKey.startsWith('sharedContext.management.agentSkills.featured.summaries.')).toBe(true);
      expect(Object.keys(entry).sort()).toEqual(['category', 'name', 'source', 'summaryKey']);
      summaryKeys.add(entry.summaryKey);
      pairs.add(`${entry.source}/${entry.name}`);
    }
    expect(summaryKeys.size).toBe(14);
    expect(pairs.size).toBe(14);
    expect(pairs.has('anthropics/skills/docx')).toBe(true);
    expect(pairs.has('anthropics/skills/xlsx')).toBe(true);
    expect(pairs.has('anthropics/skills/pptx')).toBe(true);
    expect(pairs.has('anthropics/skills/pdf')).toBe(true);
    expect(pairs.has('vercel-labs/agent-browser/agent-browser')).toBe(true);
    expect(pairs.has('microsoft/playwright-cli/playwright-cli')).toBe(true);
    expect(pairs.has('citrolabs/ego-lite/ego-browser')).toBe(true);
    expect(pairs.has('mattpocock/skills/research')).toBe(true);
    expect(pairs.has('obra/superpowers/brainstorming')).toBe(true);
    expect(pairs.has('obra/superpowers/writing-plans')).toBe(true);
    expect(pairs.has('anthropics/skills/skill-creator')).toBe(true);
    expect(pairs.has('anthropics/skills/frontend-design')).toBe(true);
    expect(pairs.has('anthropics/skills/canvas-design')).toBe(true);
    expect(pairs.has('heygen-com/hyperframes/slideshow')).toBe(true);
  });

  it('groups selected skills by source in first-appearance order and deduplicates repeated entries', () => {
    expect(groupAgentSkillSelectionsBySource([])).toEqual([]);
    expect(groupAgentSkillSelectionsBySource([
      { source: 'anthropics/skills', name: 'docx' },
      { source: 'vercel-labs/agent-browser', name: 'agent-browser' },
      { source: 'anthropics/skills', name: 'xlsx' },
      { source: 'anthropics/skills', name: 'docx' },
      { source: 'obra/superpowers', name: 'brainstorming' },
      { source: 'vercel-labs/agent-browser', name: 'agent-browser' },
      { source: '', name: 'ignored' },
      { source: 'obra/superpowers', name: '' },
    ])).toEqual([
      { source: 'anthropics/skills', names: ['docx', 'xlsx'] },
      { source: 'vercel-labs/agent-browser', names: ['agent-browser'] },
      { source: 'obra/superpowers', names: ['brainstorming'] },
    ]);
  });
});
