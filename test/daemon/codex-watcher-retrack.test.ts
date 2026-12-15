import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, stat, utimes, appendFile } from 'fs/promises';
import { tmpdir, homedir } from 'os';
import { join } from 'path';

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: { emit: vi.fn() },
}));

vi.mock('../../src/util/logger.js', () => ({
  default: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

vi.mock('../../src/store/session-store.js', () => ({
  updateSessionState: vi.fn(),
}));

import {
  startWatchingSpecificFile,
  refreshTrackedSession,
  retrackLatestRollout,
  stopWatching,
  parseLine,
  resetParseStateForTests,
} from '../../src/daemon/codex-watcher.js';
import { timelineEmitter } from '../../src/daemon/timeline-emitter.js';

function sessionMetaLine(cwd: string): string {
  return JSON.stringify({
    timestamp: '2026-04-05T00:00:00.000Z',
    type: 'session_meta',
    payload: { id: 'test-id', cwd, cli_version: '0.113.0', source: 'cli', model_provider: 'openai' },
  });
}

function userMessageLine(message: string): string {
  return JSON.stringify({
    timestamp: '2026-04-05T00:01:00.000Z',
    type: 'event_msg',
    payload: { type: 'user_message', message, images: [], local_images: [] },
  });
}

function taskStartedLine(): string {
  return JSON.stringify({
    timestamp: '2026-04-05T00:02:00.000Z',
    type: 'event_msg',
    payload: { type: 'task_started' },
  });
}

function taskCompleteLine(): string {
  return JSON.stringify({
    timestamp: '2026-04-05T00:03:00.000Z',
    type: 'event_msg',
    payload: { type: 'task_complete' },
  });
}

async function waitUntil(fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('waitUntil timeout');
}

describe('codex retrackLatestRollout', () => {
  let projectDir: string;
  let sessionDir: string;
  let retrackDir: string;
  let oldFile: string;
  let newFile: string;
  let otherUuidFile: string;
  const sessionName = `session-codex-retrack-${Date.now()}`;
  const sessionUuid = '11111111-1111-1111-1111-111111111111';

  beforeEach(async () => {
    resetParseStateForTests();
    vi.mocked(timelineEmitter.emit).mockClear();
    projectDir = await mkdtemp(join(tmpdir(), 'codex-retrack-proj-'));
    const now = new Date();
    sessionDir = join(
      homedir(),
      '.codex',
      'sessions',
      String(now.getUTCFullYear()),
      String(now.getUTCMonth() + 1).padStart(2, '0'),
      String(now.getUTCDate()).padStart(2, '0'),
    );
    await mkdir(sessionDir, { recursive: true });
    const prev = new Date(now.getTime() - 86_400_000);
    retrackDir = join(
      homedir(),
      '.codex',
      'sessions',
      String(prev.getUTCFullYear()),
      String(prev.getUTCMonth() + 1).padStart(2, '0'),
      String(prev.getUTCDate()).padStart(2, '0'),
    );
    await mkdir(retrackDir, { recursive: true });
    const unique = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    oldFile = join(sessionDir, `rollout-${unique}-old-${sessionUuid}.jsonl`);
    newFile = join(retrackDir, `rollout-${unique}-new-${sessionUuid}.jsonl`);
    otherUuidFile = join(retrackDir, `rollout-${unique}-other-22222222-2222-2222-2222-222222222222.jsonl`);
    await writeFile(oldFile, `${sessionMetaLine(projectDir)}\n`, 'utf8');
    await startWatchingSpecificFile(sessionName, oldFile);
    await new Promise((r) => setTimeout(r, 50));
    await writeFile(newFile, `${sessionMetaLine(projectDir)}\n${userMessageLine('retracked codex message')}\n`, 'utf8');
    const oldStat = await stat(oldFile);
    await utimes(newFile, new Date(oldStat.mtimeMs + 1000), new Date(oldStat.mtimeMs + 1000));
  });

  afterEach(async () => {
    stopWatching(sessionName);
    await rm(projectDir, { recursive: true, force: true });
    await rm(oldFile, { force: true });
    await rm(newFile, { force: true });
    await rm(otherUuidFile, { force: true });
  });

  it('switches to the latest matching rollout and replays missed lines', async () => {
    expect(await retrackLatestRollout(sessionName)).toBe(true);
    await waitUntil(() =>
      vi.mocked(timelineEmitter.emit).mock.calls.some(
        (call) => call[0] === sessionName && call[1] === 'user.message' && (call[2] as any).text === 'retracked codex message',
      ),
    );
  });

  it('does not switch to a different UUID just because it is newer', async () => {
    vi.mocked(timelineEmitter.emit).mockClear();
    await rm(newFile, { force: true });
    await writeFile(otherUuidFile, `${sessionMetaLine(projectDir)}\n${userMessageLine('wrong uuid message')}\n`, 'utf8');
    expect(await retrackLatestRollout(sessionName)).toBe(false);
    await new Promise((r) => setTimeout(r, 100));
    expect(
      vi.mocked(timelineEmitter.emit).mock.calls.some(
        (call) => call[0] === sessionName && call[1] === 'user.message' && (call[2] as any).text === 'retracked codex message',
      ),
    ).toBe(false);
    expect(
      vi.mocked(timelineEmitter.emit).mock.calls.some(
        (call) => call[0] === sessionName && call[1] === 'user.message' && (call[2] as any).text === 'wrong uuid message',
      ),
    ).toBe(false);
  });

  it('does not force idle if retracked replay shows the agent is still running', async () => {
    const runningFile = join(sessionDir, `rollout-running-${Date.now()}-${sessionUuid}.jsonl`);
    await writeFile(runningFile, `${sessionMetaLine(projectDir)}\n${taskStartedLine()}\n`, 'utf8');
    // Advance runningFile mtime +2s past oldFile to fix macOS HFS+ 1-second mtime
    // resolution race: both files created in the same second → checkNewer returns false
    // → maybeSwitchActiveFile skips the switch → running state is never detected.
    const oldStat = await stat(oldFile);
    await utimes(runningFile, new Date(oldStat.mtimeMs + 3000), new Date(oldStat.mtimeMs + 3000));
    parseLine(sessionName, taskCompleteLine());
    const readStates = () =>
      vi.mocked(timelineEmitter.emit).mock.calls
        .filter((call) => call[0] === sessionName && call[1] === 'session.state')
        .map((call) => (call[2] as any).state);
    await waitUntil(() => readStates().includes('running'));
    await refreshTrackedSession(sessionName);

    const states = readStates();
    expect(states).toContain('running');
    expect(states.at(-1)).toBe('running');

    await rm(runningFile, { force: true });
  });

  it('active watcher does not switch to a newer rollout with a different UUID in the same project', async () => {
    vi.useFakeTimers();
    const wrongUuid = '33333333-3333-3333-3333-333333333333';
    const wrongFile = join(sessionDir, `rollout-wrong-${Date.now()}-${wrongUuid}.jsonl`);
    await writeFile(wrongFile, `${sessionMetaLine(projectDir)}\n`, 'utf8');
    await appendFile(wrongFile, `${userMessageLine('wrong active watcher uuid')}\n`, 'utf8');
    const oldStat = await stat(oldFile);
    await utimes(wrongFile, new Date(oldStat.mtimeMs + 4000), new Date(oldStat.mtimeMs + 4000));
    vi.mocked(timelineEmitter.emit).mockClear();

    await vi.advanceTimersByTimeAsync(2500);

    expect(
      vi.mocked(timelineEmitter.emit).mock.calls.some(
        (call) => call[0] === sessionName && call[1] === 'user.message' && (call[2] as any).text === 'wrong active watcher uuid',
      ),
    ).toBe(false);

    await rm(wrongFile, { force: true });
    vi.useRealTimers();
  });

  it('returns false when retrackLatestRollout runs concurrently with in-flight refresh and only a different UUID file exists', async () => {
    vi.mocked(timelineEmitter.emit).mockClear();
    await rm(newFile, { force: true });
    await writeFile(otherUuidFile, `${sessionMetaLine(projectDir)}\n${userMessageLine('wrong uuid message')}\n`, 'utf8');

    const inFlightRefresh = refreshTrackedSession(sessionName);
    const retrackPromise = retrackLatestRollout(sessionName);
    const [retracked, refreshed] = await Promise.all([retrackPromise, inFlightRefresh]);

    expect(refreshed).toBe(true);
    expect(retracked).toBe(false);
    expect(
      vi.mocked(timelineEmitter.emit).mock.calls.some(
        (call) => call[0] === sessionName && call[1] === 'user.message' && (call[2] as any).text === 'wrong uuid message',
      ),
    ).toBe(false);
  });

  it('serializes concurrent retrackLatestRollout calls and returns false after stopWatching while work is in flight', async () => {
    await rm(newFile, { force: true });
    const inFlightRefresh = refreshTrackedSession(sessionName);
    const concurrentRetracks = Promise.all([
      retrackLatestRollout(sessionName),
      retrackLatestRollout(sessionName),
    ]);

    const results = await concurrentRetracks;
    await inFlightRefresh;
    expect(results).toEqual([false, false]);

    const inFlightBeforeStop = refreshTrackedSession(sessionName);
    const pendingRetrack = retrackLatestRollout(sessionName);
    stopWatching(sessionName);

    expect(await pendingRetrack).toBe(false);
    await inFlightBeforeStop;
  });

  it('still switches and replays a newer same-UUID rollout when retrackLatestRollout waits behind in-flight work', async () => {
    vi.mocked(timelineEmitter.emit).mockClear();
    const inFlightRefresh = refreshTrackedSession(sessionName);
    const retrackPromise = retrackLatestRollout(sessionName);

    await Promise.all([inFlightRefresh, retrackPromise]);
    await waitUntil(() =>
      vi.mocked(timelineEmitter.emit).mock.calls.some(
        (call) => call[0] === sessionName && call[1] === 'user.message' && (call[2] as any).text === 'retracked codex message',
      ),
    );
  });
});
