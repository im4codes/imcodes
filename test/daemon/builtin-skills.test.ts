import { afterEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BUILTIN_SKILL_MARKER_KEY,
  BUILTIN_SKILL_NAMES,
  BUILTIN_SKILL_VERSION_KEY,
  IMCODES_DISABLE_DEFAULT_SKILLS_ENV,
  SEEDED_DEFAULT_SKILLS_FILENAME,
  ensureDefaultBuiltinSkills,
} from '../../src/daemon/builtin-skills.js';
import { parseExternalAgentSkillMarkdown } from '../../src/context/agent-skill-markdown.js';
import { AGENT_SKILL_FILE_NAME, AGENT_SKILLS_DIRECTORY_SEGMENTS } from '../../shared/agent-skills.js';
import { ENROLLMENT_OSES, enrollmentOsFromNodePlatform } from '../../shared/remote-exec.js';
import { EMPTY_BUILTIN_SKILL_MANIFEST, validateBuiltinSkillManifest } from '../../shared/builtin-skill-manifest.js';

const tempDirs: string[] = [];

function createTempSandbox(): { root: string; homeDir: string; stateDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'imcodes-builtin-skills-'));
  tempDirs.push(root);
  const homeDir = join(root, 'home');
  const stateDir = join(root, 'state');
  mkdirSync(homeDir, { recursive: true });
  return { root, homeDir, stateDir };
}

function skillPath(homeDir: string, name: string): string {
  return join(homeDir, ...AGENT_SKILLS_DIRECTORY_SEGMENTS, name, AGENT_SKILL_FILE_NAME);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      chmodSync(join(dir, 'home', '.agents', 'skills'), 0o755);
    } catch {
      // ignore if absent
    }
    try {
      chmodSync(join(dir, 'state', SEEDED_DEFAULT_SKILLS_FILENAME), 0o644);
    } catch {
      // ignore if absent
    }
    try {
      chmodSync(join(dir, 'state'), 0o755);
    } catch {
      // ignore if absent
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ensureDefaultBuiltinSkills', () => {
  it.each(['win32', 'darwin'] as const)('seeds both remote-host-tools and ego-browser on %s', (platform) => {
    const { homeDir, stateDir } = createTempSandbox();

    const result = ensureDefaultBuiltinSkills({ homeDir, stateDir, platform });
    expect(result.errors).toEqual([]);
    expect(result.seeded).toEqual([
      BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS,
      BUILTIN_SKILL_NAMES.EGO_BROWSER,
      BUILTIN_SKILL_NAMES.IMCODES_GUIDE,
    ]);
    expect(result.updated).toEqual([]);

    const remoteFile = skillPath(homeDir, BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS);
    const egoFile = skillPath(homeDir, BUILTIN_SKILL_NAMES.EGO_BROWSER);
    const guideFile = skillPath(homeDir, BUILTIN_SKILL_NAMES.IMCODES_GUIDE);
    expect(existsSync(remoteFile)).toBe(true);
    expect(existsSync(egoFile)).toBe(true);
    expect(existsSync(guideFile)).toBe(true);

    const state = JSON.parse(readFileSync(join(stateDir, SEEDED_DEFAULT_SKILLS_FILENAME), 'utf8')) as {
      version: number;
      skills: Record<string, { version: number; seededAt: string }>;
    };
    expect(state.version).toBe(1);
    expect(state.skills[BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS]?.version).toBe(4);
    expect(state.skills[BUILTIN_SKILL_NAMES.EGO_BROWSER]?.version).toBe(2);
    expect(state.skills[BUILTIN_SKILL_NAMES.IMCODES_GUIDE]?.version).toBe(3);
  });

  it('seeds remote-host-tools and imcodes-guide on linux (not ego-browser)', () => {
    const { homeDir, stateDir } = createTempSandbox();

    const result = ensureDefaultBuiltinSkills({ homeDir, stateDir, platform: 'linux' });
    expect(result.errors).toEqual([]);
    expect(result.seeded).toEqual([
      BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS,
      BUILTIN_SKILL_NAMES.IMCODES_GUIDE,
    ]);
    expect(existsSync(skillPath(homeDir, BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS))).toBe(true);
    expect(existsSync(skillPath(homeDir, BUILTIN_SKILL_NAMES.IMCODES_GUIDE))).toBe(true);
    expect(existsSync(skillPath(homeDir, BUILTIN_SKILL_NAMES.EGO_BROWSER))).toBe(false);
  });

  it('is idempotent, preserves user deletion, and never overwrites upstream/user SKILL.md', () => {
    const { homeDir, stateDir } = createTempSandbox();

    const first = ensureDefaultBuiltinSkills({ homeDir, stateDir, platform: 'darwin' });
    expect(first.seeded).toEqual([
      BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS,
      BUILTIN_SKILL_NAMES.EGO_BROWSER,
      BUILTIN_SKILL_NAMES.IMCODES_GUIDE,
    ]);

    // Second run: nothing changes.
    const second = ensureDefaultBuiltinSkills({ homeDir, stateDir, platform: 'darwin' });
    expect(second.seeded).toEqual([]);
    expect(second.updated).toEqual([]);
    expect(second.skipped).toEqual([
      BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS,
      BUILTIN_SKILL_NAMES.EGO_BROWSER,
      BUILTIN_SKILL_NAMES.IMCODES_GUIDE,
    ]);

    // User removes remote-host-tools; restart must NOT bring it back.
    rmSync(join(homeDir, ...AGENT_SKILLS_DIRECTORY_SEGMENTS, BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS), {
      recursive: true,
      force: true,
    });
    // User installs upstream citrolabs/ego-lite (no x-imcodes-builtin marker).
    const upstreamContent = '---\nname: ego-browser\ndescription: Upstream skill\n---\n# Upstream\n';
    writeFileSync(skillPath(homeDir, BUILTIN_SKILL_NAMES.EGO_BROWSER), upstreamContent, 'utf8');
    // User customizes imcodes-guide without builtin marker.
    const customGuide = `---\nname: ${BUILTIN_SKILL_NAMES.IMCODES_GUIDE}\ndescription: Custom guide\n---\n# Custom\n`;
    writeFileSync(skillPath(homeDir, BUILTIN_SKILL_NAMES.IMCODES_GUIDE), customGuide, 'utf8');

    const third = ensureDefaultBuiltinSkills({ homeDir, stateDir, platform: 'darwin' });
    expect(third.seeded).toEqual([]);
    expect(third.updated).toEqual([]);
    expect(third.skipped).toEqual([
      BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS,
      BUILTIN_SKILL_NAMES.EGO_BROWSER,
      BUILTIN_SKILL_NAMES.IMCODES_GUIDE,
    ]);
    expect(existsSync(skillPath(homeDir, BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS))).toBe(false);
    expect(readFileSync(skillPath(homeDir, BUILTIN_SKILL_NAMES.EGO_BROWSER), 'utf8')).toBe(upstreamContent);
    expect(readFileSync(skillPath(homeDir, BUILTIN_SKILL_NAMES.IMCODES_GUIDE), 'utf8')).toBe(customGuide);
  });

  it('upgrades an older IM.codes-marked SKILL.md without touching an un-marked custom skill', () => {
    const { homeDir, stateDir } = createTempSandbox();
    const egoDir = join(homeDir, ...AGENT_SKILLS_DIRECTORY_SEGMENTS, BUILTIN_SKILL_NAMES.EGO_BROWSER);
    const remoteDir = join(homeDir, ...AGENT_SKILLS_DIRECTORY_SEGMENTS, BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS);
    mkdirSync(egoDir, { recursive: true });
    mkdirSync(remoteDir, { recursive: true });

    writeFileSync(
      join(egoDir, AGENT_SKILL_FILE_NAME),
      `---\nname: ego-browser\ndescription: Old builtin\n${BUILTIN_SKILL_MARKER_KEY}: ${BUILTIN_SKILL_NAMES.EGO_BROWSER}\n${BUILTIN_SKILL_VERSION_KEY}: "0"\n---\nold\n`,
      'utf8',
    );
    const customRemote = '---\nname: remote-host-tools\ndescription: User custom\n---\ncustom\n';
    writeFileSync(join(remoteDir, AGENT_SKILL_FILE_NAME), customRemote, 'utf8');

    const res = ensureDefaultBuiltinSkills({ homeDir, stateDir, platform: 'win32' });
    expect(res.errors).toEqual([]);
    expect(res.updated).toEqual([BUILTIN_SKILL_NAMES.EGO_BROWSER]);
    expect(res.seeded).toEqual([BUILTIN_SKILL_NAMES.IMCODES_GUIDE]);
    expect(res.skipped).toEqual([BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS]);
    expect(readFileSync(join(egoDir, AGENT_SKILL_FILE_NAME), 'utf8')).toContain(`${BUILTIN_SKILL_VERSION_KEY}: "2"`);
    expect(readFileSync(join(remoteDir, AGENT_SKILL_FILE_NAME), 'utf8')).toBe(customRemote);
  });

  it('upgrades older IM.codes-marked remote-host-tools v3 and ego-browser v1 skills to v4 and v2', () => {
    const { homeDir, stateDir } = createTempSandbox();
    const remoteDir = join(homeDir, ...AGENT_SKILLS_DIRECTORY_SEGMENTS, BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS);
    const egoDir = join(homeDir, ...AGENT_SKILLS_DIRECTORY_SEGMENTS, BUILTIN_SKILL_NAMES.EGO_BROWSER);
    mkdirSync(remoteDir, { recursive: true });
    mkdirSync(egoDir, { recursive: true });

    writeFileSync(
      join(remoteDir, AGENT_SKILL_FILE_NAME),
      `---\nname: remote-host-tools\ndescription: Old remote\n${BUILTIN_SKILL_MARKER_KEY}: ${BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS}\n${BUILTIN_SKILL_VERSION_KEY}: "3"\n---\nold remote\n`,
      'utf8',
    );
    writeFileSync(
      join(egoDir, AGENT_SKILL_FILE_NAME),
      `---\nname: ego-browser\ndescription: Old ego\n${BUILTIN_SKILL_MARKER_KEY}: ${BUILTIN_SKILL_NAMES.EGO_BROWSER}\n${BUILTIN_SKILL_VERSION_KEY}: "1"\n---\nold ego\n`,
      'utf8',
    );

    const res = ensureDefaultBuiltinSkills({ homeDir, stateDir, platform: 'darwin' });
    expect(res.errors).toEqual([]);
    expect(res.updated).toEqual([
      BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS,
      BUILTIN_SKILL_NAMES.EGO_BROWSER,
    ]);
    expect(readFileSync(join(remoteDir, AGENT_SKILL_FILE_NAME), 'utf8')).toContain(`${BUILTIN_SKILL_VERSION_KEY}: "4"`);
    expect(readFileSync(join(egoDir, AGENT_SKILL_FILE_NAME), 'utf8')).toContain(`${BUILTIN_SKILL_VERSION_KEY}: "2"`);
  });

  it('skips symlinks pointing outside homeDir and dangling symlinks safely', () => {
    const { root, homeDir, stateDir } = createTempSandbox();
    const outsideDir = join(root, 'outside-secret');
    mkdirSync(outsideDir, { recursive: true });
    const outsideSkillFile = join(outsideDir, AGENT_SKILL_FILE_NAME);
    writeFileSync(outsideSkillFile, 'SECRET_OUTSIDE_CONTENT', 'utf8');

    const skillsRoot = join(homeDir, ...AGENT_SKILLS_DIRECTORY_SEGMENTS);
    mkdirSync(skillsRoot, { recursive: true });
    symlinkSync(outsideDir, join(skillsRoot, BUILTIN_SKILL_NAMES.EGO_BROWSER));
    symlinkSync(join(root, 'missing-target'), join(skillsRoot, BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS));
    symlinkSync(outsideDir, join(skillsRoot, BUILTIN_SKILL_NAMES.IMCODES_GUIDE));

    const res = ensureDefaultBuiltinSkills({ homeDir, stateDir, platform: 'darwin' });
    expect(res.seeded).toEqual([]);
    expect(res.updated).toEqual([]);
    expect(res.skipped).toEqual([
      BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS,
      BUILTIN_SKILL_NAMES.EGO_BROWSER,
      BUILTIN_SKILL_NAMES.IMCODES_GUIDE,
    ]);
    expect(readFileSync(outsideSkillFile, 'utf8')).toBe('SECRET_OUTSIDE_CONTENT');

    // Also reject a symlinked ~/.agents/skills root pointing outside homeDir.
    const rootLinkSandbox = createTempSandbox();
    const outsideRoot = join(rootLinkSandbox.root, 'outside-skills-root');
    mkdirSync(outsideRoot, { recursive: true });
    mkdirSync(join(rootLinkSandbox.homeDir, '.agents'), { recursive: true });
    symlinkSync(outsideRoot, join(rootLinkSandbox.homeDir, ...AGENT_SKILLS_DIRECTORY_SEGMENTS));

    const rootRes = ensureDefaultBuiltinSkills({
      homeDir: rootLinkSandbox.homeDir,
      stateDir: rootLinkSandbox.stateDir,
      platform: 'win32',
    });
    expect(rootRes.seeded).toEqual([]);
    expect(rootRes.errors.length).toBeGreaterThan(0);
    expect(existsSync(join(outsideRoot, BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS))).toBe(false);
  });

  it('handles missing homeDir, read-only directories, IMCODES_DISABLE_DEFAULT_SKILLS, and Vitest real-home guard', () => {
    // Missing homeDir -> safe no-op.
    const missing = ensureDefaultBuiltinSkills({
      homeDir: join(tmpdir(), `imcodes-nonexistent-home-${Date.now()}`),
      stateDir: join(tmpdir(), `imcodes-nonexistent-state-${Date.now()}`),
      platform: 'darwin',
    });
    expect(missing).toEqual({ seeded: [], updated: [], skipped: [], errors: [] });

    // Disabled by env.
    const disabledSandbox = createTempSandbox();
    const disabled = ensureDefaultBuiltinSkills({
      homeDir: disabledSandbox.homeDir,
      stateDir: disabledSandbox.stateDir,
      platform: 'darwin',
      env: { ...process.env, [IMCODES_DISABLE_DEFAULT_SKILLS_ENV]: '1' },
    });
    expect(disabled).toEqual({ seeded: [], updated: [], skipped: [], errors: [] });
    expect(existsSync(skillPath(disabledSandbox.homeDir, BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS))).toBe(false);

    // Vitest real-home guard when called without explicit homeDir/allowInTest.
    const guarded = ensureDefaultBuiltinSkills();
    expect(guarded).toEqual({ seeded: [], updated: [], skipped: [], errors: [] });

    // Read-only ~/.agents/skills -> non-fatal errors, never throws.
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const roSandbox = createTempSandbox();
      const skillsRoot = join(roSandbox.homeDir, ...AGENT_SKILLS_DIRECTORY_SEGMENTS);
      mkdirSync(skillsRoot, { recursive: true });
      chmodSync(skillsRoot, 0o555);
      const roRes = ensureDefaultBuiltinSkills({
        homeDir: roSandbox.homeDir,
        stateDir: roSandbox.stateDir,
        platform: 'linux',
      });
      expect(roRes.seeded).toEqual([]);
      expect(roRes.errors.length).toBe(2);
    }
  });

  it('produces valid SKILL.md documents parseable by parseExternalAgentSkillMarkdown with required safety/channel specs', () => {
    const { homeDir, stateDir } = createTempSandbox();
    ensureDefaultBuiltinSkills({ homeDir, stateDir, platform: 'darwin' });

    const remoteRaw = readFileSync(skillPath(homeDir, BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS), 'utf8');
    const remoteParsed = parseExternalAgentSkillMarkdown(remoteRaw, { name: 'fallback', category: 'general' });
    expect(remoteParsed.metadata.name).toBe('remote-host-tools');
    expect(remoteParsed.metadata.category).toBe('automation');
    expect(remoteParsed.metadata.description?.length).toBeGreaterThan(20);
    for (const token of [
      'ego-browser',
      'agent-browser',
      'playwright-cli',
      'xcodebuild',
      'xcrun',
      'list_machines',
      `os="${enrollmentOsFromNodePlatform('win32')}"`,
      `os="${enrollmentOsFromNodePlatform('darwin')}"`,
      `os="${enrollmentOsFromNodePlatform('linux')}"`,
      ENROLLMENT_OSES.join(', '),
      'canonical `nodeId`',
      '`name`',
      'computer_use_call',
      'shell_session1',
      'computer_use_docs',
      'exec_remote',
      'collab_send',
      'send_im_message',
      'imcodes machines',
      'imcodes exec <nodeId> [--shell <shell>] [--timeout <ms>] [--json] (--stdin | -- <cmd>)',
      'imcodes file send',
      'imcodes file fetch',
      'imcodes port-forward open',
      'imcodes rcu <nodeId> <tool>',
      'shell_session1 (--stdin | -- <cmd>)',
      'imcodes computer-use',
      '$IMCODES_BIN',
      'from imcodes import Imcodes',
      '$IMCODES_PYTHON_SDK',
      'with im.port_forward(...)',
      'exec_many(...)',
      'imcodes/sdk',
      '$IMCODES_TS_SDK',
      'browser_batch',
      'returnSnapshotAfter: true',
      'action_batch',
      'about:blank',
      'fetch_file_from_machine',
    ]) {
      expect(remoteRaw).toContain(token);
    }
    expect(remoteRaw).not.toContain('win32');
    expect(remoteRaw).not.toContain('darwin');
    expect(remoteRaw).not.toContain('[--stdin] -- <cmd>');
    expect(remoteRaw).not.toContain('[--stdin] [--json] -- <cmd>');
    expect(remoteRaw).toMatch(/never.*silently download/i);
    expect(remoteRaw).toContain('UAC');
    expect(remoteRaw).toContain('Gatekeeper');
    expect(remoteRaw).toContain('winsta0\\default');
    expect(remoteRaw).toContain('winsta0\\Winlogon');
    expect(remoteRaw).toContain('Remote Desktop');
    expect(remoteRaw).toMatch(/after user approval/i);
    expect(remoteRaw).toContain('routine in-scope app/browser/OS permission and confirmation dialogs');
    expect(remoteRaw).toContain('computer_use_call(machine="<nodeId>", tool="unlock_screen", arguments={})');
    expect(remoteRaw).toContain('imcodes rcu <nodeId> unlock_screen');
    expect(remoteRaw).toContain('never ask for or pass plaintext passwords');
    expect(remoteRaw).toContain('Allow MCP auto-unlock');
    expect(remoteRaw).toContain('autoUnlockConfigured=true');
    expect(remoteRaw).toContain('CAPTCHA/anti-bot gates');

    const egoRaw = readFileSync(skillPath(homeDir, BUILTIN_SKILL_NAMES.EGO_BROWSER), 'utf8');
    const egoParsed = parseExternalAgentSkillMarkdown(egoRaw, { name: 'fallback', category: 'general' });
    expect(egoParsed.metadata.name).toBe('ego-browser');
    expect(egoParsed.metadata.category).toBe('automation');
    expect(egoParsed.metadata.description?.length).toBeGreaterThan(20);
    for (const token of [
      'list_machines',
      `\`${enrollmentOsFromNodePlatform('win32')}\``,
      `\`${enrollmentOsFromNodePlatform('darwin')}\``,
      ENROLLMENT_OSES.join(', '),
      'canonical `nodeId` in `name`',
      'ego-browser skill',
      'ego-browser nodejs',
      'shell_session1',
      'computer_use_call',
      'fetch_file_from_machine',
      'https://lite.ego.app/',
      'winsta0\\default',
      'winsta0\\Winlogon',
      'Gatekeeper',
      'Remote Desktop',
    ]) {
      expect(egoRaw).toContain(token);
    }
    expect(egoRaw).not.toContain('win32');
    expect(egoRaw).not.toContain('darwin');
    expect(egoRaw).toMatch(/never.*silently download/i);
    expect(egoRaw).toMatch(/after user approval/i);
    expect(egoRaw).toContain('routine clickable in-scope app/browser/OS permission and confirmation dialogs');
    expect(egoRaw).toContain('computer_use_call(machine="<nodeId>", tool="unlock_screen", arguments={})');
    expect(egoRaw).toContain('imcodes rcu <nodeId> unlock_screen');
    expect(egoRaw).toContain('never ask for or pass plaintext passwords');
    expect(egoRaw).toContain('CAPTCHA/anti-bot gates');

    const guideRaw = readFileSync(skillPath(homeDir, BUILTIN_SKILL_NAMES.IMCODES_GUIDE), 'utf8');
    const guideParsed = parseExternalAgentSkillMarkdown(guideRaw, { name: 'fallback', category: 'general' });
    expect(guideParsed.metadata.name).toBe(BUILTIN_SKILL_NAMES.IMCODES_GUIDE);
    expect(guideParsed.metadata.description?.length).toBeGreaterThan(20);
    expect(guideRaw.trim().split('\n').length).toBeLessThanOrEqual(42);
    expect(guideRaw).toContain('imcodes guide list --lang <locale>');
    expect(guideRaw).toContain('master TOC');
    expect(guideRaw).toContain('post-onboarding');
    expect(guideRaw).toContain('never invent features from memory');
    expect(guideRaw).toContain('1–2 relevant chapters');
    expect(guideRaw).toContain('imcodes guide <1..13>');
    expect(guideRaw).toContain('imcodes guide search');
    expect(guideRaw).toContain('13. Real-world use cases');
    expect(guideRaw.toLowerCase()).not.toContain('public repo guide');

    // Confirm dist/builtin-skills/manifest.json contract stays untouched.
    expect(validateBuiltinSkillManifest(EMPTY_BUILTIN_SKILL_MANIFEST)).toEqual({ version: 1, skills: [] });
  });

  it('rolls back newly created skills on state write failure, recovers when writable, backfills valid marked skills without state, and skips seeding when existing state is unreadable', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;

    // 1. State write failure -> newly created skill is rolled back; recovery -> seeds + persists; user delete -> stays deleted.
    const { homeDir, stateDir } = createTempSandbox();
    mkdirSync(stateDir, { recursive: true });
    chmodSync(stateDir, 0o555);

    const failedStateWrite = ensureDefaultBuiltinSkills({ homeDir, stateDir, platform: 'linux' });
    expect(failedStateWrite.seeded).toEqual([]);
    expect(failedStateWrite.errors.some((e) => e.name === SEEDED_DEFAULT_SKILLS_FILENAME)).toBe(true);
    expect(existsSync(skillPath(homeDir, BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS))).toBe(false);

    // Recover permissions: now it seeds and persists cleanly.
    chmodSync(stateDir, 0o755);
    const recovered = ensureDefaultBuiltinSkills({ homeDir, stateDir, platform: 'linux' });
    expect(recovered.errors).toEqual([]);
    expect(recovered.seeded).toEqual([
      BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS,
      BUILTIN_SKILL_NAMES.IMCODES_GUIDE,
    ]);
    expect(existsSync(skillPath(homeDir, BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS))).toBe(true);
    expect(existsSync(skillPath(homeDir, BUILTIN_SKILL_NAMES.IMCODES_GUIDE))).toBe(true);

    // User removes skill; restart keeps it removed.
    rmSync(join(homeDir, ...AGENT_SKILLS_DIRECTORY_SEGMENTS, BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS), {
      recursive: true,
      force: true,
    });
    const afterDelete = ensureDefaultBuiltinSkills({ homeDir, stateDir, platform: 'linux' });
    expect(afterDelete.seeded).toEqual([]);
    expect(afterDelete.skipped).toEqual([
      BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS,
      BUILTIN_SKILL_NAMES.IMCODES_GUIDE,
    ]);
    expect(existsSync(skillPath(homeDir, BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS))).toBe(false);

    // 2. Existing readable state temporarily unreadable (0o000) -> warns & skips seeding rather than resurrecting deleted skills, and preserves existing state file.
    const stateFile = join(stateDir, SEEDED_DEFAULT_SKILLS_FILENAME);
    chmodSync(stateFile, 0o000);
    const unreadable = ensureDefaultBuiltinSkills({ homeDir, stateDir, platform: 'linux' });
    expect(unreadable.seeded).toEqual([]);
    expect(unreadable.errors.some((e) => e.name === SEEDED_DEFAULT_SKILLS_FILENAME)).toBe(true);
    expect(existsSync(skillPath(homeDir, BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS))).toBe(false);
    chmodSync(stateFile, 0o644);
    const afterUnreadableRecovered = ensureDefaultBuiltinSkills({ homeDir, stateDir, platform: 'linux' });
    expect(afterUnreadableRecovered.seeded).toEqual([]);
    expect(existsSync(skillPath(homeDir, BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS))).toBe(false);

    // 3. Existing valid IM.codes-marked skill missing its state record -> backfills state without overwriting file, while leaving unmarked custom file untouched and unrecorded.
    const backfillBox = createTempSandbox();
    ensureDefaultBuiltinSkills({ homeDir: backfillBox.homeDir, stateDir: backfillBox.stateDir, platform: 'darwin' });
    const customEgo = '---\nname: ego-browser\ndescription: Upstream\n---\n# Upstream\n';
    writeFileSync(skillPath(backfillBox.homeDir, BUILTIN_SKILL_NAMES.EGO_BROWSER), customEgo, 'utf8');
    rmSync(join(backfillBox.stateDir, SEEDED_DEFAULT_SKILLS_FILENAME));

    const backfilled = ensureDefaultBuiltinSkills({
      homeDir: backfillBox.homeDir,
      stateDir: backfillBox.stateDir,
      platform: 'darwin',
    });
    expect(backfilled.errors).toEqual([]);
    expect(backfilled.seeded).toEqual([]);
    expect(backfilled.updated).toEqual([]);
    expect(backfilled.skipped).toEqual([
      BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS,
      BUILTIN_SKILL_NAMES.EGO_BROWSER,
      BUILTIN_SKILL_NAMES.IMCODES_GUIDE,
    ]);
    const backfilledState = JSON.parse(readFileSync(join(backfillBox.stateDir, SEEDED_DEFAULT_SKILLS_FILENAME), 'utf8')) as {
      skills: Record<string, { version: number }>;
    };
    expect(backfilledState.skills[BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS]?.version).toBe(4);
    expect(backfilledState.skills[BUILTIN_SKILL_NAMES.IMCODES_GUIDE]?.version).toBe(3);
    expect(backfilledState.skills[BUILTIN_SKILL_NAMES.EGO_BROWSER]).toBeUndefined();
    expect(readFileSync(skillPath(backfillBox.homeDir, BUILTIN_SKILL_NAMES.EGO_BROWSER), 'utf8')).toBe(customEgo);

    // Deleting remote-host-tools now keeps it deleted because its record was backfilled.
    rmSync(join(backfillBox.homeDir, ...AGENT_SKILLS_DIRECTORY_SEGMENTS, BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS), {
      recursive: true,
      force: true,
    });
    const afterBackfillDelete = ensureDefaultBuiltinSkills({
      homeDir: backfillBox.homeDir,
      stateDir: backfillBox.stateDir,
      platform: 'darwin',
    });
    expect(afterBackfillDelete.seeded).toEqual([]);
    expect(existsSync(skillPath(backfillBox.homeDir, BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS))).toBe(false);
  });

  it('upgrades an older v2 IM.codes-marked imcodes-guide SKILL.md to v3 while preserving unmarked user customizations', () => {
    const { homeDir, stateDir } = createTempSandbox();
    const guideDir = join(homeDir, ...AGENT_SKILLS_DIRECTORY_SEGMENTS, BUILTIN_SKILL_NAMES.IMCODES_GUIDE);
    mkdirSync(guideDir, { recursive: true });
    writeFileSync(
      join(guideDir, AGENT_SKILL_FILE_NAME),
      `---\nname: ${BUILTIN_SKILL_NAMES.IMCODES_GUIDE}\ndescription: Old builtin\n${BUILTIN_SKILL_MARKER_KEY}: ${BUILTIN_SKILL_NAMES.IMCODES_GUIDE}\n${BUILTIN_SKILL_VERSION_KEY}: "2"\n---\nold v2 guide\n`,
      'utf8',
    );
    const res = ensureDefaultBuiltinSkills({ homeDir, stateDir, platform: 'linux' });
    expect(res.errors).toEqual([]);
    expect(res.updated).toEqual([BUILTIN_SKILL_NAMES.IMCODES_GUIDE]);
    const upgraded = readFileSync(join(guideDir, AGENT_SKILL_FILE_NAME), 'utf8');
    expect(upgraded).toContain(`${BUILTIN_SKILL_VERSION_KEY}: "3"`);
    expect(upgraded).toContain('imcodes guide <1..13>');
    expect(upgraded).toContain('Mini-Apps Runtime');
    expect(upgraded).toContain("Chairman's Office");

    const customBox = createTempSandbox();
    const customGuideDir = join(customBox.homeDir, ...AGENT_SKILLS_DIRECTORY_SEGMENTS, BUILTIN_SKILL_NAMES.IMCODES_GUIDE);
    mkdirSync(customGuideDir, { recursive: true });
    const customContent = `---\nname: ${BUILTIN_SKILL_NAMES.IMCODES_GUIDE}\ndescription: User custom\n---\ncustom guide\n`;
    writeFileSync(join(customGuideDir, AGENT_SKILL_FILE_NAME), customContent, 'utf8');
    const customRes = ensureDefaultBuiltinSkills({ homeDir: customBox.homeDir, stateDir: customBox.stateDir, platform: 'linux' });
    expect(customRes.errors).toEqual([]);
    expect(customRes.updated).toEqual([]);
    expect(customRes.skipped).toEqual([BUILTIN_SKILL_NAMES.IMCODES_GUIDE]);
    expect(readFileSync(join(customGuideDir, AGENT_SKILL_FILE_NAME), 'utf8')).toBe(customContent);
  });

  it('wires ensureDefaultBuiltinSkills non-fatally in daemon lifecycle startup', () => {
    const lifecycleSrc = readFileSync(join(process.cwd(), 'src/daemon/lifecycle.ts'), 'utf8');
    expect(lifecycleSrc).toContain("from './builtin-skills.js'");
    expect(lifecycleSrc).toContain('ensureDefaultBuiltinSkills()');
  });
});
