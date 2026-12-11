import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getSessionMock = vi.hoisted(() => vi.fn());
const listSessionsMock = vi.hoisted(() => vi.fn(() => []));

vi.mock('../../src/store/session-store.js', () => ({
  getSession: getSessionMock,
  upsertSession: vi.fn(),
  listSessions: listSessionsMock,
}));

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: { emit: vi.fn(), on: vi.fn() },
}));

vi.mock('../../src/util/logger.js', () => ({
  default: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

import { startHookServer } from '../../src/daemon/hook-server.js';

function sendRawRequest(
  port: number,
  path: string,
  chunks: Buffer[],
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      agent: false,
      hostname: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
    }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    for (const chunk of chunks) {
      req.write(chunk);
    }
    req.end();
  });
}

describe('hook-server payload overflow and unhandled request exception safety', () => {
  let server: http.Server;
  let port: number;

  beforeEach(async () => {
    vi.clearAllMocks();
    const res = await startHookServer(vi.fn());
    server = res.server;
    port = res.port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('returns HTTP 413 cleanly when chunked POST /notify exceeds MAX_BODY_SIZE', async () => {
    const chunkA = Buffer.alloc(600 * 1024, 'a');
    const chunkB = Buffer.alloc(600 * 1024, 'b'); // total 1.2 MiB > 1 MiB MAX_BODY_SIZE

    const res = await sendRawRequest(port, '/notify', [chunkA, chunkB]);
    expect(res.status).toBe(413);
    expect(res.body).toBe('payload too large');
  });

  it('returns HTTP 500 cleanly instead of hanging when an unexpected error is thrown in the outer request callback or route handler', async () => {
    listSessionsMock.mockImplementationOnce(() => {
      throw new Error('simulated outer callback failure');
    });
    const outerRes = await sendRawRequest(
      port,
      '/notify',
      [Buffer.from(JSON.stringify({ event: 'tool_start', session: 'deck_proj_brain' }))],
      { 'x-imcodes-session': 'deck_proj_brain' },
    );
    expect(outerRes.status).toBe(500);
    expect(JSON.parse(outerRes.body)).toEqual({ ok: false, error: 'internal_error' });

    getSessionMock.mockImplementationOnce(() => {
      throw new Error('simulated unexpected store error');
    });
    const payload = Buffer.from(JSON.stringify({ event: 'tool_start', session: 'deck_proj_brain', tool: 'Read' }));
    const res = await sendRawRequest(port, '/notify', [payload]);
    expect(res.status).toBe(500);
    expect(JSON.parse(res.body)).toEqual({ ok: false, error: 'internal_error' });
  });
});
