import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { OpenClawProvider } from '../../src/agent/providers/openclaw.js';

describe('OpenClawProvider pre-handshake WebSocket close handling', () => {
  const servers: WebSocketServer[] = [];
  const providers: OpenClawProvider[] = [];

  async function startWss(): Promise<{ wss: WebSocketServer; url: string }> {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(wss);
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const addr = wss.address();
    if (!addr || typeof addr === 'string') throw new Error('unexpected wss address');
    return { wss, url: `ws://127.0.0.1:${addr.port}` };
  }

  afterEach(async () => {
    await Promise.allSettled(providers.splice(0).map((p) => p.disconnect()));
    await Promise.allSettled(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
  });

  it('rejects connect() cleanly when gateway closes before hello-ok instead of hanging', async () => {
    const { wss, url } = await startWss();
    wss.on('connection', (ws) => {
      ws.send(JSON.stringify({ type: 'event', event: 'connect.challenge', payload: { nonce: 'n1' } }));
      ws.once('message', () => {
        ws.close(1008, 'policy close before hello-ok');
      });
    });

    const provider = new OpenClawProvider();
    providers.push(provider);

    await expect(
      Promise.race([
        provider.connect({ url, token: 'tok' }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('connect() hung')), 2_000)),
      ]),
    ).rejects.toMatchObject({ code: 'CONNECTION_LOST' });
  });

  it('rejects reconnect attempt cleanly when close occurs before hello-ok and continues scheduling next reconnect', async () => {
    const { wss, url } = await startWss();
    let connCount = 0;

    const thirdConnected = new Promise<void>((resolve) => {
      wss.on('connection', (ws) => {
        connCount += 1;
        const attempt = connCount;
        ws.send(JSON.stringify({ type: 'event', event: 'connect.challenge', payload: { nonce: `n-${attempt}` } }));
        ws.once('message', () => {
          if (attempt === 1) {
            ws.send(JSON.stringify({ type: 'event', event: 'hello-ok' }));
            setTimeout(() => ws.close(1012, 'restart'), 30);
          } else if (attempt === 2) {
            // Close silently before hello-ok on reconnect
            ws.close(1000, 'closing during reconnect handshake');
          } else {
            ws.send(JSON.stringify({ type: 'event', event: 'hello-ok' }));
            resolve();
          }
        });
      });
    });

    const provider = new OpenClawProvider();
    providers.push(provider);
    await provider.connect({ url, token: 'tok' });

    // Attempt 2 runs after 1s backoff and closes before hello-ok; attempt 3 runs ~2s later and succeeds.
    await expect(
      Promise.race([
        thirdConnected,
        new Promise((_, reject) => setTimeout(() => reject(new Error('reconnect loop stalled after pre-handshake close')), 6_000)),
      ]),
    ).resolves.toBeUndefined();
    expect(connCount).toBeGreaterThanOrEqual(3);
  });
});
