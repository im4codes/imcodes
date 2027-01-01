import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Mocks must be hoisted via vi.hoisted so they exist when vi.mock factories run ──

const {
  upsertSessionMock, startWatchingMock, startWatchingFileMock,
  isWatchingMock, sessionExistsMock, newSessionMock, getDriverMock, getSessionMock,
  capturePaneMock, timelineReadMock,
  codexStartWatchingByIdMock, codexIsWatchingMock, codexIsFileClaimedMock,
  jsonlStopWatchingMock, codexStopWatchingMock, opencodeStopWatchingMock,
  killSessionMock, timelineEmitMock, emitSessionInlineErrorMock,
  removeSessionMock,
  launchTransportSessionMock, getTransportRuntimeMock,
  getAgentVersionMock,
} = vi.hoisted(() => ({
  upsertSessionMock: vi.fn(),
  startWatchingMock: vi.fn().mockResolvedValue(undefined),
  startWatchingFileMock: vi.fn().mockResolvedValue(undefined),
  isWatchingMock: vi.fn().mockReturnValue(false),
  sessionExistsMock: vi.fn().mockResolvedValue(false),
  newSessionMock: vi.fn().mockResolvedValue(undefined),
  getDriverMock: vi.fn(),
  getSessionMock: vi.fn(() => null),
  capturePaneMock: vi.fn().mockResolvedValue([]),
  timelineReadMock: vi.fn(() => Promise.resolve([])),
  codexStartWatchingByIdMock: vi.fn().mockResolvedValue(undefined),
  codexIsWatchingMock: vi.fn().mockReturnValue(false),
  codexIsFileClaimedMock: vi.fn().mockReturnValue(false),
  jsonlStopWatchingMock: vi.fn(),
  codexStopWatchingMock: vi.fn(),
  opencodeStopWatchingMock: vi.fn(),
  killSessionMock: vi.fn().mockResolvedValue(undefined),
  timelineEmitMock: vi.fn(),
  emitSessionInlineErrorMock: vi.fn(),
  removeSessionMock: vi.fn(),
  launchTransportSessionMock: vi.fn().mockResolvedValue(undefined),
  getTransportRuntimeMock: vi.fn().mockReturnValue(null),
  getAgentVersionMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/store/session-store.js', () => ({
  upsertSession: upsertSessionMock,
  getSession: getSessionMock,
  removeSession: removeSessionMock,
  createRuntimeEpoch: vi.fn(() => 'runtime-epoch-new'),
}));

vi.mock('../../src/daemon/jsonl-watcher.js', () => ({
  reserveSessionFile: vi.fn(), reassignSessionFile: vi.fn(),
  startWatchingFile: startWatchingFileMock,
  startWatching: startWatchingMock,
  stopWatching: jsonlStopWatchingMock,
  isWatching: isWatchingMock,
  preClaimFile: vi.fn(),
  claudeProjectDir: (dir: string) => `/mock-claude-projects/${dir.replace(/\//g, '-')}`,
  findJsonlPathBySessionId: (dir: string, id: string) => `/mock-claude-projects/${dir.replace(/\//g, '-')}/${id}.jsonl`,
  ensureClaudeSessionFile: vi.fn().mockResolvedValue('/mock/seed.jsonl'),
}));

vi.mock('../../src/daemon/codex-watcher.js', () => ({
  ensureSessionFile: vi.fn().mockResolvedValue('/mock/codex-rollout.jsonl'),
  startWatching: vi.fn().mockResolvedValue(undefined),
  startWatchingSpecificFile: vi.fn().mockResolvedValue(undefined),
  startWatchingById: codexStartWatchingByIdMock,
  stopWatching: codexStopWatchingMock,
  isWatching: codexIsWatchingMock,
  isFileClaimedByOther: codexIsFileClaimedMock,
  findRolloutPathByUuid: vi.fn().mockResolvedValue(null),
}));

vi.mock('../../src/daemon/opencode-watcher.js', () => ({
  startWatching: vi.fn().mockResolvedValue(undefined),
  stopWatching: opencodeStopWatchingMock,
  isWatching: vi.fn().mockReturnValue(false),
}));

vi.mock('../../src/agent/tmux.js', () => ({
  newSession: newSessionMock,
  killSession: killSessionMock,
  sessionExists: sessionExistsMock,
  capturePane: capturePaneMock,
  sendKey: vi.fn().mockResolvedValue(undefined),
  sendKeys: vi.fn().mockResolvedValue(undefined),
  getPanePids: vi.fn().mockResolvedValue([]),
  getPaneId: vi.fn().mockResolvedValue('%resource-pane'),
}));

vi.mock('../../src/daemon/session-resource-service.js', () => ({
  registerTmuxSessionResource: vi.fn().mockResolvedValue(undefined),
  releaseSessionResources: vi.fn().mockResolvedValue({ released: 0, failed: 0 }),
  resourceOwnerEnv: vi.fn(() => ({})),
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  getDriver: getDriverMock,
  launchTransportSession: launchTransportSessionMock,
  getTransportRuntime: getTransportRuntimeMock,
}));

vi.mock('../../src/agent/agent-version.js', () => ({
  getAgentVersion: getAgentVersionMock,
}));

vi.mock('../../src/daemon/timeline-store.js', () => ({
  timelineStore: { readPreferred: timelineReadMock, read: timelineReadMock, append: vi.fn() },
}));

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: { emit: timelineEmitMock, on: vi.fn(() => () => {}), epoch: 0, replay: vi.fn(() => ({ events: [], truncated: false })), forgetSession: vi.fn() },
}));

vi.mock('../../src/daemon/session-error.js', () => ({
  emitSessionInlineError: emitSessionInlineErrorMock,
}));

import { identityPromptHash } from '../../src/util/identity-prompt-hash.js';
import { subSessionName, detectShells, startSubSession, stopSubSession, rebuildSubSessions, readSubSessionResponse, normalizeShellBinForHost } from '../../src/daemon/subsession-manager.js';
import { resolveSubSessionCwd } from '../../src/daemon/subsession-cwd.js';
import { upsertSession } from '../../src/store/session-store.js';
import { startWatchingFile, startWatching } from '../../src/daemon/jsonl-watcher.js';

describe('subSessionName()', () => {
  it('prefixes with deck_sub_', () => {
    expect(subSessionName('abc12345')).toBe('deck_sub_abc12345');
  });

  it('does not produce standard deck_ prefix', () => {
    // Must be distinguishable from normal sessions like deck_proj_brain
    const name = subSessionName('xyz');
    expect(name.startsWith('deck_sub_')).toBe(true);
    expect(name).not.toMatch(/deck_[^s]/);
  });
});

describe('detectShells()', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('returns an array', async () => {
    const shells = await detectShells();
    expect(Array.isArray(shells)).toBe(true);
  });

  it('includes SHELL env var when it exists', async () => {
    const original = process.env.SHELL;
    // Only test if SHELL is set and the binary actually exists (CI may not have it)
    if (original) {
      const shells = await detectShells();
      // SHELL should be first in list if it exists on disk
      const { existsSync } = await import('node:fs');
      if (existsSync(original)) {
        expect(shells[0]).toBe(original);
      }
    }
  });

  it('returns no duplicates', async () => {
    const shells = await detectShells();
    const unique = new Set(shells);
    expect(unique.size).toBe(shells.length);
  });

  it('all returned paths are absolute', async () => {
    const shells = await detectShells();
    for (const s of shells) {
      expect(s.startsWith('/')).toBe(true);
    }
  });
});

describe('normalizeShellBinForHost()', () => {
  it('rejects Windows shell paths on unix hosts', () => {
    expect(normalizeShellBinForHost('C:\\Windows\\system32\\cmd.exe')).toBeUndefined();
    expect(normalizeShellBinForHost('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')).toBeUndefined();
  });

  it('accepts unix shell paths when they exist', () => {
    expect(normalizeShellBinForHost('/bin/sh')).toBe('/bin/sh');
  });

  it('accepts bare unix shell commands', () => {
    expect(normalizeShellBinForHost('fish')).toBe('fish');
    expect(normalizeShellBinForHost('pwsh')).toBe('pwsh');
  });
});

// ── startSubSession: ccSessionId stored in session-store ─────────────────────
// Regression: sub-sessions were upserted without ccSessionId, causing
// restoreFromStore to fall back to startWatching (directory scan) which
// stole the main session's JSONL file on daemon restart.

describe('startSubSession — ccSessionId stored in session-store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSessionMock.mockReturnValue(null);
    sessionExistsMock.mockResolvedValue(false);
    newSessionMock.mockResolvedValue(undefined);
    getDriverMock.mockReturnValue({
      buildLaunchCommand: () => 'claude --dangerously-skip-permissions --session-id test-id',
      buildResumeCommand: () => 'claude --dangerously-skip-permissions --resume test-id',
      postLaunch: undefined,
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('passes ccSessionId to upsertSession for claude-code sub-sessions', async () => {
    await startSubSession({
      id: 'sub123',
      type: 'claude-code',
      cwd: '/proj',
      ccSessionId: 'abc-uuid-123',
    });

    expect(upsertSession).toHaveBeenCalledWith(
      expect.objectContaining({ ccSessionId: 'abc-uuid-123' }),
    );
  });

  it('persists a process sub-session startup identity digest (never the text); a restart derives the text from the identity store', async () => {
    await startSubSession({
      id: 'identity-contract',
      type: 'claude-code',
      cwd: '/proj',
      identityPrompt: 'You are the release engineer.',
      provisionedIdentityHash: 'identity-sha256',
    });

    expect(upsertSession).toHaveBeenCalledWith(expect.objectContaining({
      appliedIdentityHash: identityPromptHash('You are the release engineer.'),
      provisionedIdentityHash: 'identity-sha256',
    }));
    for (const [record] of upsertSession.mock.calls) expect(JSON.stringify(record)).not.toContain('You are the release engineer.');
  });

  it('calls startWatchingFile (not startWatching) for cc sub-session with ccSessionId', async () => {
    await startSubSession({
      id: 'sub456',
      type: 'claude-code',
      cwd: '/proj',
      ccSessionId: 'my-session-uuid',
    });

    expect(startWatchingFile).toHaveBeenCalledWith(
      'deck_sub_sub456',
      expect.stringContaining('my-session-uuid.jsonl'),
      'my-session-uuid',
    );
    expect(startWatching).not.toHaveBeenCalled();
  });

  it('auto-generates ccSessionId when absent and still calls startWatchingFile', async () => {
    await startSubSession({
      id: 'sub789',
      type: 'claude-code',
      cwd: '/proj',
      ccSessionId: null,
    });

    // Codex's fix: CC sub-sessions always get a UUID via randomUUID()
    expect(startWatchingFile).toHaveBeenCalledWith(
      'deck_sub_sub789',
      expect.stringContaining('.jsonl'),
      expect.any(String),
    );
  });

  it('upsertSession always has ccSessionId for claude-code (auto-generated if null)', async () => {
    await startSubSession({
      id: 'sub999',
      type: 'claude-code',
      cwd: '/proj',
      ccSessionId: null,
    });

    const call = vi.mocked(upsertSession).mock.calls[0]?.[0] as Record<string, unknown>;
    // Should be a valid UUID string, not undefined or null
    expect(typeof call.ccSessionId).toBe('string');
    expect(call.ccSessionId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('preserves logical identity and replaces runtime epoch when a process authority is created', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_sub_identity',
      sessionInstanceId: 'logical-instance',
      runtimeEpoch: 'runtime-epoch-old',
      createdAt: 42,
    });

    await startSubSession({ id: 'identity', type: 'claude-code', cwd: '/proj' });

    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      sessionInstanceId: 'logical-instance',
      runtimeEpoch: 'runtime-epoch-new',
      createdAt: 42,
    }));
  });
});

describe('startSubSession — shellBin host normalization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionExistsMock.mockResolvedValue(false);
    newSessionMock.mockResolvedValue(undefined);
    getDriverMock.mockReturnValue({
      buildLaunchCommand: vi.fn(() => '/bin/sh'),
      buildResumeCommand: vi.fn(() => '/bin/sh'),
      postLaunch: undefined,
    });
  });

  it('drops incompatible Windows shellBin on unix hosts before launch', async () => {
    await startSubSession({
      id: 'shell-win-path',
      type: 'shell',
      cwd: '/proj',
      shellBin: 'C:\\Windows\\system32\\cmd.exe',
    });

    const buildLaunchCommand = getDriverMock.mock.results[0]?.value.buildLaunchCommand as ReturnType<typeof vi.fn>;
    expect(buildLaunchCommand).toHaveBeenCalledWith(
      'deck_sub_shell-win-path',
      expect.not.objectContaining({ shellBin: 'C:\\Windows\\system32\\cmd.exe' }),
    );

    expect(upsertSession).toHaveBeenCalledWith(
      expect.not.objectContaining({ shellBin: 'C:\\Windows\\system32\\cmd.exe' }),
    );
  });
});

describe('resolveSubSessionCwd', () => {
  it('keeps an explicit cwd', () => {
    expect(resolveSubSessionCwd('/proj', '/parent')).toBe('/proj');
  });
  it('inherits the parent project dir when cwd is missing or blank', () => {
    expect(resolveSubSessionCwd(undefined, '/parent')).toBe('/parent');
    expect(resolveSubSessionCwd(null, '/parent')).toBe('/parent');
    expect(resolveSubSessionCwd('', '/parent')).toBe('/parent');
    expect(resolveSubSessionCwd('   ', '/parent')).toBe('/parent');
  });
  it('falls back to a stored project dir before giving up', () => {
    expect(resolveSubSessionCwd(undefined, undefined, '/stored')).toBe('/stored');
    expect(resolveSubSessionCwd('', '  ', '/stored')).toBe('/stored');
  });
  it('returns undefined when nothing usable is available', () => {
    expect(resolveSubSessionCwd(undefined, undefined)).toBeUndefined();
    expect(resolveSubSessionCwd('', '  ', '')).toBeUndefined();
  });
});

describe('startSubSession — inherits parent project cwd', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionExistsMock.mockResolvedValue(false);
    newSessionMock.mockResolvedValue(undefined);
    getDriverMock.mockReturnValue({
      buildLaunchCommand: vi.fn(() => 'cd "/Users/dev/projects/ssr" && /opt/homebrew/bin/fish'),
      buildResumeCommand: vi.fn(() => '/opt/homebrew/bin/fish'),
      postLaunch: undefined,
    });
  });

  it('launches a shell sub-session in the parent project dir when no cwd was provided', async () => {
    // Regression: an empty cwd previously left tmux/ConPTY at their default
    // directory ("/") instead of the project.
    getSessionMock.mockImplementation((name: string) =>
      name === 'deck_ssr_brain'
        ? { name: 'deck_ssr_brain', projectName: 'ssr', projectDir: '/Users/dev/projects/ssr' }
        : null,
    );

    await startSubSession({
      id: 'shell-no-cwd',
      type: 'shell',
      parentSession: 'deck_ssr_brain',
    });

    // tmux `-c` start-directory / ConPTY node-pty spawn cwd
    expect(newSessionMock).toHaveBeenCalledWith(
      'deck_sub_shell-no-cwd',
      expect.any(String),
      expect.objectContaining({ cwd: '/Users/dev/projects/ssr' }),
    );
    // driver's `cd`-prefixed launch command also keys off the inherited cwd
    const buildLaunchCommand = getDriverMock.mock.results[0]?.value.buildLaunchCommand as ReturnType<typeof vi.fn>;
    expect(buildLaunchCommand).toHaveBeenCalledWith(
      'deck_sub_shell-no-cwd',
      expect.objectContaining({ cwd: '/Users/dev/projects/ssr' }),
    );
    // persisted record backfills the correct projectDir
    expect(upsertSession).toHaveBeenCalledWith(
      expect.objectContaining({ projectDir: '/Users/dev/projects/ssr' }),
    );
  });
});

describe('startSubSession — transport SDK agents do not use tmux', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSessionMock.mockImplementation(() => null);
    sessionExistsMock.mockResolvedValue(false);
    getTransportRuntimeMock.mockReturnValue(null);
  });

  it('launches claude-code-sdk via launchTransportSession instead of getDriver/newSession', async () => {
    getSessionMock.mockImplementation((name: string) => (
      name === 'deck_proj_brain' ? { name, projectName: 'proj' } : null
    ));

    await startSubSession({
      id: 'sdk-sub1',
      type: 'claude-code-sdk',
      cwd: '/proj',
      ccSessionId: 'cc-sdk-session-id',
      parentSession: 'deck_proj_brain',
      description: 'SDK test',
      identityPrompt: 'You are the release engineer.',
    });

    expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_sub_sdk-sub1',
      agentType: 'claude-code-sdk',
      projectDir: '/proj',
      projectName: 'proj',
      parentSession: 'deck_proj_brain',
      description: 'SDK test',
      identityPrompt: 'You are the release engineer.',
      fresh: true,
      userCreated: true,
    }));
    expect(String(launchTransportSessionMock.mock.calls[0][0].ccSessionId)).toMatch(/^[0-9a-f-]{36}$/);
    expect(getDriverMock).not.toHaveBeenCalled();
    expect(newSessionMock).not.toHaveBeenCalled();
  });

  it('persists the auto-provision identity digest after a transport launch', async () => {
    let childReads = 0;
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { name, projectName: 'proj' };
      if (name !== 'deck_sub_sdk-identity') return null;
      childReads += 1;
      return childReads === 1 ? null : {
        name,
        projectName: 'proj',
        role: 'w1',
        agentType: 'claude-code-sdk',
        projectDir: '/proj',
        state: 'idle',
        restarts: 0,
        restartTimestamps: [],
        createdAt: 1,
        updatedAt: 1,
      };
    });

    await startSubSession({
      id: 'sdk-identity',
      type: 'claude-code-sdk',
      cwd: '/proj',
      parentSession: 'deck_proj_brain',
      identityPrompt: 'You are the release engineer.',
      provisionedIdentityHash: 'identity-sha256',
      fresh: true,
    });

    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_sub_sdk-identity',
      provisionedIdentityHash: 'identity-sha256',
    }));
  });
});

describe('SAFE_SESSION_NAME_RE — session name validation', () => {
  // Import the regex pattern indirectly by testing stopSubSession behavior
  // The regex is: /^deck_sub_[a-zA-Z0-9_-]+$/

  it('accepts valid session names', () => {
    const re = /^deck_sub_[a-zA-Z0-9_-]+$/;
    expect(re.test('deck_sub_abc12345')).toBe(true);
    expect(re.test('deck_sub_my-session-id')).toBe(true);
    expect(re.test('deck_sub_a_b_c')).toBe(true);
  });

  it('rejects injection attempts', () => {
    const re = /^deck_sub_[a-zA-Z0-9_-]+$/;
    expect(re.test('deck_sub_$(whoami)')).toBe(false);
    expect(re.test('deck_sub_; rm -rf /')).toBe(false);
    expect(re.test('deck_sub_`id`')).toBe(false);
    expect(re.test('../../../etc/passwd')).toBe(false);
    expect(re.test('deck_sub_a b c')).toBe(false);
    expect(re.test('')).toBe(false);
  });
});

describe('stopSubSession()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionExistsMock.mockResolvedValue(false);
    getTransportRuntimeMock.mockReturnValue(null);
    getSessionMock.mockReturnValue({
      name: 'deck_sub_worker',
      projectName: 'deck_sub_worker',
      role: 'w1',
      agentType: 'claude-code',
      projectDir: '/proj',
      state: 'running',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
      parentSession: 'deck_proj_brain',
    });
  });

  it('emits stopping before stopped and only announces subsession.closed after verified success', async () => {
    const serverLink = { send: vi.fn() };

    const result = await stopSubSession('deck_sub_worker', serverLink);

    expect(result).toEqual({
      ok: true,
      closed: ['deck_sub_worker'],
      failed: [],
    });
    expect(jsonlStopWatchingMock).toHaveBeenCalledWith('deck_sub_worker');
    expect(codexStopWatchingMock).toHaveBeenCalledWith('deck_sub_worker');
    expect(opencodeStopWatchingMock).toHaveBeenCalledWith('deck_sub_worker');
    expect(killSessionMock).toHaveBeenCalledWith('deck_sub_worker');
    expect(timelineEmitMock.mock.calls[0]).toEqual(['deck_sub_worker', 'session.state', { state: 'stopping' }]);
    expect(timelineEmitMock).toHaveBeenCalledWith('deck_sub_worker', 'session.state', { state: 'stopped' });
    expect(removeSessionMock).toHaveBeenCalledWith('deck_sub_worker');
    expect(serverLink.send).toHaveBeenCalledWith({
      type: 'subsession.closed',
      id: 'worker',
      sessionName: 'deck_sub_worker',
    });
  });

  it('keeps authoritative state and emits error instead of stopped when close verification fails', async () => {
    const serverLink = { send: vi.fn() };
    sessionExistsMock.mockResolvedValue(true);

    const result = await stopSubSession('deck_sub_worker', serverLink);

    expect(result.ok).toBe(false);
    expect(result.closed).toEqual([]);
    expect(result.failed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionName: 'deck_sub_worker', stage: 'verify' }),
      ]),
    );
    expect(timelineEmitMock.mock.calls[0]).toEqual(['deck_sub_worker', 'session.state', { state: 'stopping' }]);
    expect(timelineEmitMock).toHaveBeenCalledWith(
      'deck_sub_worker',
      'session.state',
      expect.objectContaining({ state: 'error' }),
    );
    expect(timelineEmitMock).not.toHaveBeenCalledWith('deck_sub_worker', 'session.state', { state: 'stopped' });
    expect(emitSessionInlineErrorMock).toHaveBeenCalledWith(
      'deck_sub_worker',
      'Sub-session close failed during verify: session still exists after kill',
    );
    expect(removeSessionMock).not.toHaveBeenCalledWith('deck_sub_worker');
    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_sub_worker',
      state: 'error',
    }));
    expect(serverLink.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'subsession.closed' }));
  });

  it('does not emit stopped or remove the sub-session when subsession.closed persistence fails', async () => {
    const serverLink = {
      send: vi.fn((msg: { type?: string }) => {
        if (msg.type === 'subsession.closed') throw new Error('bridge offline');
      }),
    };

    const result = await stopSubSession('deck_sub_worker', serverLink);

    expect(result.ok).toBe(false);
    expect(result.failed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionName: 'deck_sub_worker', stage: 'persist', message: 'bridge offline' }),
      ]),
    );
    expect(removeSessionMock).not.toHaveBeenCalledWith('deck_sub_worker');
    expect(timelineEmitMock).not.toHaveBeenCalledWith('deck_sub_worker', 'session.state', { state: 'stopped' });
    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_sub_worker',
      state: 'error',
    }));
    expect(emitSessionInlineErrorMock).toHaveBeenCalledWith(
      'deck_sub_worker',
      'Sub-session close failed during persist: bridge offline',
    );
  });
});

describe('readSubSessionResponse()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionExistsMock.mockResolvedValue(true);
    capturePaneMock.mockResolvedValue(['still running']);
    timelineReadMock.mockResolvedValue([
      { type: 'user.message', payload: { text: 'hi' } },
      { type: 'assistant.text', payload: { text: 'done' } },
    ]);
  });

  it('uses stored structured state for codex instead of terminal prompt detection', async () => {
    getSessionMock.mockReturnValue({ agentType: 'codex', state: 'running' });
    capturePaneMock.mockResolvedValue(['>']);

    const result = await readSubSessionResponse('deck_sub_1');

    expect(result).toEqual({ status: 'working' });
  });

  it('returns idle response for codex when stored state is idle', async () => {
    getSessionMock.mockReturnValue({ agentType: 'codex', state: 'idle' });
    capturePaneMock.mockResolvedValue(['still running looking pane']);

    const result = await readSubSessionResponse('deck_sub_2');

    expect(result).toEqual({ status: 'idle', response: 'done' });
  });

  it('still falls back to terminal detection for shell sessions', async () => {
    getSessionMock.mockReturnValue({ agentType: 'shell', state: 'running' });
    capturePaneMock.mockResolvedValue(['$']);

    const result = await readSubSessionResponse('deck_sub_3');

    expect(result).toEqual({ status: 'idle', response: 'done' });
  });
});

describe('rebuildSubSessions — transport sessions are lazy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSessionMock.mockReturnValue(null);
    getTransportRuntimeMock.mockReturnValue(null);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('persists transport sub-session metadata without launching the provider runtime', async () => {
    await rebuildSubSessions([{
      id: 'lazy-codex',
      type: 'codex-sdk',
      cwd: '/proj',
      label: 'Cx1',
      providerSessionId: 'codex-provider-session',
      requestedModel: 'gpt-5.5',
      parentSession: 'deck_cd_brain',
      runtimeType: 'transport',
    }]);

    expect(launchTransportSessionMock).not.toHaveBeenCalled();
    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_sub_lazy-codex',
      agentType: 'codex-sdk',
      projectDir: '/proj',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      providerSessionId: 'codex-provider-session',
      requestedModel: 'gpt-5.5',
      label: 'Cx1',
      parentSession: 'deck_cd_brain',
      state: 'idle',
    }));
  });

  it('a replayed rebuild of unchanged sub-sessions writes nothing', async () => {
    // Production shape: the server re-sends subsession.rebuild_all on every
    // reconnect. Measured on a live daemon this replayed 113 sub-sessions every
    // 40-90s, rewriting every record each time, because `updatedAt: now` made
    // each one compare as changed. RSS swung 405MB -> 1621MB at 76% CPU and the
    // resulting GC pauses stalled the loop, which caused the next reconnect.
    const sub = {
      id: 'replayed', type: 'codex-sdk', cwd: '/proj', label: 'Cx1',
      providerSessionId: 'codex-provider-session', requestedModel: 'gpt-5.5',
      parentSession: 'deck_cd_brain', runtimeType: 'transport',
    } as Parameters<typeof rebuildSubSessions>[0][number];

    await rebuildSubSessions([sub]);
    expect(upsertSessionMock, 'the first rebuild persists the record').toHaveBeenCalledTimes(1);
    const persisted = upsertSessionMock.mock.calls[0]![0] as Record<string, unknown>;

    // The store holds what the rebuild produced, but stamped a MINUTE ago —
    // the real gap between reconnects. Without this the replay would land in
    // the same millisecond and `updatedAt` would match by accident, so the test
    // would pass even if the comparison still counted that field.
    getSessionMock.mockReturnValue({ ...persisted, updatedAt: (persisted.updatedAt as number) - 60_000 });
    upsertSessionMock.mockClear();

    await rebuildSubSessions([sub]);
    await rebuildSubSessions([sub]);
    expect(
      upsertSessionMock,
      'replaying a rebuild over unchanged records must not touch the store',
    ).not.toHaveBeenCalled();
  });

  it('still writes when something real changed', async () => {
    // The skip must be about substance, not about skipping work.
    const base = {
      id: 'changed', type: 'codex-sdk', cwd: '/proj', label: 'Cx1',
      parentSession: 'deck_cd_brain', runtimeType: 'transport',
    } as Parameters<typeof rebuildSubSessions>[0][number];

    await rebuildSubSessions([base]);
    const persisted = upsertSessionMock.mock.calls[0]![0] as Record<string, unknown>;
    getSessionMock.mockReturnValue({ ...persisted, updatedAt: (persisted.updatedAt as number) - 60_000 });
    upsertSessionMock.mockClear();

    await rebuildSubSessions([{ ...base, label: 'Cx1 renamed' }]);
    expect(upsertSessionMock, 'a real change is still persisted').toHaveBeenCalledTimes(1);
    expect(upsertSessionMock.mock.calls[0]![0]).toMatchObject({ label: 'Cx1 renamed' });
  });

  it('a replayed rebuild does not resurrect a session the restart-loop breaker stopped', async () => {
    // The breaker marks `error` after MAX_RESTARTS failures and the health
    // sweep skips that state. Rebuild replays on every reconnect and forced
    // `idle`, clearing the marker — so the sweep respawned, the session died,
    // and the breaker re-fired. Measured live: "Restart loop detected" 8 times
    // in 300s for two sub-sessions, indefinitely.
    getSessionMock.mockReturnValue({
      name: 'deck_sub_looping', state: 'error',
      error: 'Restart loop detected: more than 3 restarts within 5 minutes',
      updatedAt: Date.now() - 60_000,
    });

    await rebuildSubSessions([{
      id: 'looping', type: 'codex', cwd: '/proj', parentSession: 'deck_cd_brain',
    } as Parameters<typeof rebuildSubSessions>[0][number]]);

    const written = upsertSessionMock.mock.calls.map((c) => c[0] as Record<string, unknown>);
    for (const record of written) {
      expect(record.state, 'the stop marker must survive a rebuild replay').toBe('error');
    }
  });

  it('still brings a healthy stored session back as idle', async () => {
    // The preservation must be narrow: only the breaker's terminal marker.
    getSessionMock.mockReturnValue({
      name: 'deck_sub_healthy', state: 'stopped', updatedAt: Date.now() - 60_000,
    });

    await rebuildSubSessions([{
      id: 'healthy', type: 'codex', cwd: '/proj', parentSession: 'deck_cd_brain',
    } as Parameters<typeof rebuildSubSessions>[0][number]]);

    const written = upsertSessionMock.mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(written.length).toBeGreaterThan(0);
    for (const record of written) {
      expect(record.state, 'a non-terminal state is still re-derived').toBe('idle');
    }
  });

  it.each([
    ['claude-code-sdk', 'CC Preset'],
    ['qwen', 'Qwen Preset'],
    ['deepseek-harness', 'DeepSeek Preset'],
    ['pi', 'Pi Preset'],
  ])('rehydrates the server-authoritative preset for %s after daemon restart', async (type, ccPresetId) => {
    await rebuildSubSessions([{
      id: `preset-${type}`,
      type,
      cwd: '/proj',
      requestedModel: 'MiniMax-M3',
      // The durable server/web wire calls this field ccPresetId. A daemon
      // restart must not silently drop it before provider runtime assembly.
      ccPresetId,
    } as Parameters<typeof rebuildSubSessions>[0][number] & { ccPresetId: string }]);

    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: `deck_sub_preset-${type}`,
      agentType: type,
      requestedModel: 'MiniMax-M3',
      ccPreset: ccPresetId,
    }));
  });

  it.each(['claude-code-sdk', 'qwen', 'deepseek-harness', 'pi'])('keeps direct %s rebuilds unbound from presets', async (type) => {
    await rebuildSubSessions([{
      id: `direct-${type}`,
      type,
      cwd: '/proj',
      requestedModel: 'provider-owned-model',
    }]);

    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: `deck_sub_direct-${type}`,
      agentType: type,
      requestedModel: 'provider-owned-model',
    }));
    expect(upsertSessionMock.mock.calls.at(-1)?.[0]?.ccPreset).toBeUndefined();
  });

  it('clears a stale local credential route when the durable rebuild explicitly selects no preset', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_sub_direct-after-preset',
      agentType: 'pi',
      projectDir: '/proj',
      state: 'idle',
      ccPreset: 'Other User Private Route',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
    });

    await rebuildSubSessions([{
      id: 'direct-after-preset',
      type: 'pi',
      cwd: '/proj',
      ccPresetId: null,
      requestedModel: 'provider-owned-model',
    }]);

    expect(upsertSessionMock.mock.calls.at(-1)?.[0]).toMatchObject({
      name: 'deck_sub_direct-after-preset',
      requestedModel: 'provider-owned-model',
      ccPreset: undefined,
    });
  });

  it('clears foreign SDK requestedModel when switching or rebuilding a sub-session onto agy-sdk while preserving valid AGY models', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_sub_codex_to_agy',
      agentType: 'codex-sdk',
      requestedModel: 'gpt-6-sol',
      activeModel: 'gpt-6-sol',
      projectDir: '/proj',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
    });

    await rebuildSubSessions([
      { id: 'codex_to_agy', type: 'agy-sdk', cwd: '/proj' },
      { id: 'explicit_foreign_to_agy', type: 'agy-sdk', cwd: '/proj', requestedModel: 'opus' },
      { id: 'valid_agy', type: 'agy-sdk', cwd: '/proj', requestedModel: 'gemini-4-neon-high' },
    ]);

    const calls = upsertSessionMock.mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(calls[0]).toMatchObject({
      name: 'deck_sub_codex_to_agy',
      agentType: 'agy-sdk',
      requestedModel: undefined,
      activeModel: 'gemini-helium-high',
    });
    expect(calls[1]).toMatchObject({
      name: 'deck_sub_explicit_foreign_to_agy',
      agentType: 'agy-sdk',
      requestedModel: undefined,
      activeModel: 'gemini-helium-high',
    });
    expect(calls[2]).toMatchObject({
      name: 'deck_sub_valid_agy',
      agentType: 'agy-sdk',
      requestedModel: 'gemini-4-neon-high',
      activeModel: 'gemini-4-neon-high',
    });
  });
});

// ── rebuildSubSessions: legacy gemini records & identity preservation ──────

describe('rebuildSubSessions — legacy compatibility & identity preservation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Session already exists in tmux (rebuild, not create)
    sessionExistsMock.mockResolvedValue(true);
    getDriverMock.mockReturnValue({
      buildLaunchCommand: () => 'codex --full-auto',
      buildResumeCommand: () => 'codex resume test',
      postLaunch: undefined,
    });
  });

  it('degrades gracefully without throwing when rebuilding a legacy gemini record', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_sub_rebuild1',
      agentType: 'gemini',
      geminiSessionId: 'stored-uuid-1234',
      state: 'running',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1000,
    });

    await expect(rebuildSubSessions([{
      id: 'rebuild1',
      type: 'gemini',
      cwd: '/proj',
    }])).resolves.toBeUndefined();

    expect(upsertSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ geminiSessionId: 'stored-uuid-1234', state: 'idle' }),
    );
  });

  it('preserves both logical identity and runtime authority while reattaching an existing process', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_sub_identity-rebuild',
      agentType: 'codex',
      state: 'idle',
      sessionInstanceId: 'logical-stable',
      runtimeEpoch: 'runtime-stable',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 100,
    });

    await rebuildSubSessions([{ id: 'identity-rebuild', type: 'codex', cwd: '/proj' }]);

    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      sessionInstanceId: 'logical-stable',
      runtimeEpoch: 'runtime-stable',
    }));
  });
});

// ── rebuildSubSessions: never restarts a stopped sub-session's watcher ──────
// Regression: rebuildSubSessions is replayed on every server reconnect and
// only checked tmux (sessionExists), never the persisted `state`. A
// sub-session already marked 'stopped' — whose tmux artifact (remain-on-exit)
// still exists — got its jsonl-watcher restarted on every reconnect, free to
// adopt another live session's file via directory scan.

describe('rebuildSubSessions — never restarts a stopped sub-session watcher', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionExistsMock.mockResolvedValue(true);
    isWatchingMock.mockReturnValue(false);
    codexIsWatchingMock.mockReturnValue(false);
  });

  it('does not call startWatchingFile for a claude-code sub-session marked state=stopped', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_sub_5907196l',
      agentType: 'claude-code',
      ccSessionId: 'stale-sub-uuid',
      state: 'stopped',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1000,
    });

    await rebuildSubSessions([{
      id: '5907196l',
      type: 'claude-code',
      cwd: '/proj',
      ccSessionId: 'stale-sub-uuid',
    } as Parameters<typeof rebuildSubSessions>[0][number]]);

    expect(startWatchingFileMock).not.toHaveBeenCalled();
    // Metadata normalization still runs — this is a watcher-only guard.
    expect(upsertSessionMock).toHaveBeenCalled();
  });

  it('does not call codex startWatchingById for a codex sub-session marked state=stopped', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_sub_codexstopped',
      agentType: 'codex',
      codexSessionId: 'stale-codex-uuid',
      state: 'stopped',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1000,
    });

    await rebuildSubSessions([{
      id: 'codexstopped',
      type: 'codex',
      cwd: '/proj',
      codexSessionId: 'stale-codex-uuid',
    } as Parameters<typeof rebuildSubSessions>[0][number]]);

    expect(codexStartWatchingByIdMock).not.toHaveBeenCalled();
  });

  it('still restarts the watcher for a live (non-stopped) claude-code sub-session', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_sub_5907196l',
      agentType: 'claude-code',
      ccSessionId: 'live-sub-uuid',
      state: 'running',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1000,
    });

    await rebuildSubSessions([{
      id: '5907196l',
      type: 'claude-code',
      cwd: '/proj',
      ccSessionId: 'live-sub-uuid',
    } as Parameters<typeof rebuildSubSessions>[0][number]]);

    expect(startWatchingFileMock).toHaveBeenCalledWith('deck_sub_5907196l', expect.stringContaining('live-sub-uuid'));
  });

  it('rejects unsupported or removed agent types in startSubSession before getDriver', async () => {
    await expect(startSubSession({
      id: 'legacy1',
      type: 'gemini-sdk' as never,
      cwd: '/proj',
    })).rejects.toThrow("Unsupported or removed agent type 'gemini-sdk'");

    await expect(startSubSession({
      id: 'legacy2',
      type: 'gemini' as never,
      cwd: '/proj',
    })).rejects.toThrow("Unsupported or removed agent type 'gemini'");

    expect(getDriverMock).not.toHaveBeenCalled();
  });

  it('keeps versioned local transportConfig across both transport and process rebuildSubSessions branches', async () => {
    // 1. Process branch: existing record with version 1002 must ignore unversioned & stale rebuilds,
    //    then accept strictly newer version 1003.
    getSessionMock.mockReturnValue({
      name: 'deck_sub_procver',
      agentType: 'claude-code',
      state: 'idle',
      sessionInstanceId: 'inst-proc',
      transportConfig: { customFlag: 'new-v1002' },
      transportConfigVersion: 1002,
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1000,
    });

    await rebuildSubSessions([{
      id: 'procver',
      type: 'claude-code',
      cwd: '/proj',
      transportConfig: { customFlag: 'stale-unversioned', extraOld: true },
    }]);
    expect(upsertSessionMock).toHaveBeenLastCalledWith(expect.objectContaining({
      name: 'deck_sub_procver',
      transportConfig: { customFlag: 'new-v1002' },
      transportConfigVersion: 1002,
    }));

    await rebuildSubSessions([{
      id: 'procver',
      type: 'claude-code',
      cwd: '/proj',
      transportConfig: { customFlag: 'stale-v1001', extraOld: true },
      transportConfigVersion: 1001,
    }]);
    expect(upsertSessionMock).toHaveBeenLastCalledWith(expect.objectContaining({
      name: 'deck_sub_procver',
      transportConfig: { customFlag: 'new-v1002' },
      transportConfigVersion: 1002,
    }));

    await rebuildSubSessions([{
      id: 'procver',
      type: 'claude-code',
      cwd: '/proj',
      transportConfig: { customFlag: 'newer-v1003' },
      transportConfigVersion: 1003,
    }]);
    expect(upsertSessionMock).toHaveBeenLastCalledWith(expect.objectContaining({
      name: 'deck_sub_procver',
      transportConfig: { customFlag: 'newer-v1003' },
      transportConfigVersion: 1003,
    }));

    // 2. Transport branch: unversioned stale rebuild over versioned local record is a no-op (writes nothing).
    upsertSessionMock.mockClear();
    getSessionMock.mockReturnValue({
      name: 'deck_sub_trver',
      projectName: 'deck_sub_trver',
      role: 'w1',
      agentType: 'qwen',
      projectDir: '/proj',
      state: 'idle',
      runtimeType: 'transport',
      providerId: 'qwen',
      transportConfig: { customFlag: 'new-v1002' },
      transportConfigVersion: 1002,
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1000,
      updatedAt: 1000,
    });

    await rebuildSubSessions([{
      id: 'trver',
      type: 'qwen',
      cwd: '/proj',
      transportConfig: { customFlag: 'stale-unversioned' },
    }]);
    expect(upsertSessionMock).not.toHaveBeenCalled();

    // Transport branch: strictly newer version updates config & version.
    await rebuildSubSessions([{
      id: 'trver',
      type: 'qwen',
      cwd: '/proj',
      transportConfig: { customFlag: 'newer-v1003' },
      transportConfigVersion: 1003,
    }]);
    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_sub_trver',
      transportConfig: { customFlag: 'newer-v1003' },
      transportConfigVersion: 1003,
    }));
  });

  it('preserves quotaPruned alongside quotaMeta across process sub-session rebuilds', async () => {
    const active7d = Math.floor(Date.now() / 1000) + 5 * 86_400;
    const prunedMeta = {
      secondary: { usedPercent: 28, windowDurationMins: 10_080, resetsAt: active7d },
    };
    upsertSessionMock.mockClear();
    getSessionMock.mockReturnValue({
      name: 'deck_sub_procquota',
      projectName: 'demo',
      role: 'w1',
      agentType: 'codex',
      projectDir: '/proj',
      state: 'idle',
      runtimeType: 'process',
      quotaLabel: '7d 28% 5d00h',
      quotaMeta: prunedMeta,
      quotaPruned: true,
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1000,
      updatedAt: 1000,
    });

    await rebuildSubSessions([{
      id: 'procquota',
      type: 'codex',
      cwd: '/proj',
    }]);

    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_sub_procquota',
      quotaMeta: prunedMeta,
      quotaPruned: true,
    }));
  });
});
