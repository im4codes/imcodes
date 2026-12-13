import { beforeEach, describe, expect, it, vi } from 'vitest';

const writeFileMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mkdirMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const readdirMock = vi.hoisted(() => vi.fn().mockRejectedValue(new Error('missing')));
// The watcher spawns through the exec helper (src/util/exec-helper.ts), not child_process.exec: the daemon must not fork itself.
const execMock = vi.hoisted(() => vi.fn(async (_file: string, args: readonly string[]) => (
  { stdout: args.includes('--version') ? 'codex-cli 0.113.0\n' : '', stderr: '' }
)));
const readProjectMemoryMock = vi.hoisted(() => vi.fn().mockResolvedValue('# Project context'));
const appendAgentSendDocsMock = vi.hoisted(() => vi.fn((memory: string | null) => `${memory ?? ''}\n\nAGENT_SEND_DOCS`.trim()));
const buildSessionBootstrapContextWithItemsMock = vi.hoisted(() => vi.fn().mockResolvedValue({
  text: '# Project context\n\nAGENT_SEND_DOCS',
  items: [],
}));
const buildCodexMemoryEntryMock = vi.hoisted(() => vi.fn((memory: string, timestamp: string) => JSON.stringify({
  timestamp,
  type: 'response_item',
  payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: memory }] },
})));
const timelineEmitMock = vi.hoisted(() => vi.fn());

vi.mock('fs/promises', () => ({
  watch: vi.fn(),
  readdir: readdirMock,
  stat: vi.fn(),
  open: vi.fn(),
  mkdir: mkdirMock,
  writeFile: writeFileMock,
}));

vi.mock('os', () => ({
  homedir: () => '/tmp/home',
}));

vi.mock('../../src/util/exec-helper.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/util/exec-helper.js')>();
  return {
    ...actual,
    execFileOffMain: execMock,
  };
});

vi.mock('../../src/daemon/memory-inject.js', () => ({
  readProjectMemory: readProjectMemoryMock,
  appendAgentSendDocs: appendAgentSendDocsMock,
  buildSessionBootstrapContextWithItems: buildSessionBootstrapContextWithItemsMock,
  buildCodexMemoryEntry: buildCodexMemoryEntryMock,
}));

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: {
    emit: timelineEmitMock,
  },
}));

import { ensureSessionFile } from '../../src/daemon/codex-watcher.js';
import { makeMemoryShortRef } from '../../src/context/memory-short-ref.js';

describe('ensureSessionFile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readdirMock.mockRejectedValue(new Error('missing'));
    buildSessionBootstrapContextWithItemsMock.mockResolvedValue({
      text: '# Project context\n\nAGENT_SEND_DOCS',
      items: [],
    });
    delete process.env.IMCODES_SHARED_CONTEXT_LEGACY_INJECTION_DISABLED;
  });

  it('uses one bootstrap snapshot before legacy injection is disabled', async () => {
    await ensureSessionFile('uuid-1', '/proj');

    expect(buildSessionBootstrapContextWithItemsMock).toHaveBeenCalledWith('/proj', 'proj');
    expect(buildCodexMemoryEntryMock).toHaveBeenCalledWith(expect.any(String), expect.any(String));
  });

  it('uses a neutral bootstrap message instead of legacy memory when legacy injection is disabled', async () => {
    process.env.IMCODES_SHARED_CONTEXT_LEGACY_INJECTION_DISABLED = 'true';

    await ensureSessionFile('uuid-2', '/proj');

    expect(buildSessionBootstrapContextWithItemsMock).not.toHaveBeenCalled();
    expect(buildCodexMemoryEntryMock).toHaveBeenCalledWith(
      'Shared context bootstrap deferred to runtime assembly.',
      expect.any(String),
    );
  });

  it('emits a startup memory.context timeline event when processed memory exists', async () => {
    buildSessionBootstrapContextWithItemsMock.mockResolvedValue({
      text: '# Project context\n\n[Related past work]\n<related-past-work advisory="true">\n- [proj] Fix websocket reconnect loop\n</related-past-work>\n\nAGENT_SEND_DOCS',
      items: [
      {
        id: 'mem-1',
        type: 'processed',
        projectId: 'proj',
        scope: 'personal',
        projectionClass: 'recent_summary',
        summary: 'Fix websocket reconnect loop',
        createdAt: 1,
        hitCount: 3,
        relevanceScore: 0.77,
      },
      ],
    });

    await ensureSessionFile('uuid-3', '/proj', 'deck_proj_brain');

    expect(timelineEmitMock).toHaveBeenCalledWith(
      'deck_proj_brain',
      'memory.context',
      expect.objectContaining({
        reason: 'startup',
        injectedText: `[Related past work]\n<related-past-work advisory="true">\n- [proj] (${makeMemoryShortRef('projection', 'mem-1')}) Fix websocket reconnect loop\n</related-past-work>`,
      }),
      expect.any(Object),
    );
  });
});
