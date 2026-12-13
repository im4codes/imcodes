import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: { emit: vi.fn() },
}));

vi.mock('../../src/util/logger.js', () => ({
  default: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

// Intentionally omit `updateSessionState` (and `cc-presets` exports) to prove
// module load, `emitSessionState`, and `resolveCodexWatcherPresetContextWindow`
// never trip Vitest's missing-export Proxy trap on partial mocks.
vi.mock('../../src/store/session-store.js', () => ({
  getSession: () => null,
}));

vi.mock('../../src/daemon/cc-presets.js', () => ({}));

import { parseLine, resetParseStateForTests } from '../../src/daemon/codex-watcher.js';
import { timelineEmitter } from '../../src/daemon/timeline-emitter.js';

describe('codex-watcher with partial session-store and cc-presets mocks', () => {
  beforeEach(() => {
    resetParseStateForTests();
    vi.mocked(timelineEmitter.emit).mockClear();
  });

  it('imports and runs emitSessionState (running/idle) and token_count without updateSessionState', () => {
    parseLine(
      'codex-partial-mock',
      JSON.stringify({
        timestamp: '2026-04-05T00:01:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started' },
      }),
    );
    parseLine(
      'codex-partial-mock',
      JSON.stringify({
        timestamp: '2026-04-05T00:01:01.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 100, cached_input_tokens: 10, output_tokens: 20 },
          },
        },
      }),
    );
    parseLine(
      'codex-partial-mock',
      JSON.stringify({
        timestamp: '2026-04-05T00:01:02.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete' },
      }),
    );

    expect(vi.mocked(timelineEmitter.emit)).toHaveBeenCalledWith(
      'codex-partial-mock',
      'session.state',
      { state: 'running' },
      expect.objectContaining({ source: 'daemon' }),
    );
    expect(vi.mocked(timelineEmitter.emit)).toHaveBeenCalledWith(
      'codex-partial-mock',
      'usage.update',
      expect.objectContaining({ inputTokens: 90, cacheTokens: 10, outputTokens: 20 }),
      expect.objectContaining({ source: 'daemon' }),
    );
    expect(vi.mocked(timelineEmitter.emit)).toHaveBeenCalledWith(
      'codex-partial-mock',
      'session.state',
      { state: 'idle' },
      expect.objectContaining({ source: 'daemon' }),
    );
  });
});
