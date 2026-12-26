/**
 * @vitest-environment node
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { WORKSPACE_AGGREGATE_PREF_KEY } from '@shared/workspace-aggregate.js';
import { resolveChromiumExecutable } from './helpers/chromium-executable.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

function buildTimelineEvents(serverId: string, baseTs: number) {
  const tag = serverId.toUpperCase();
  const events: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 40; i += 1) {
    const isUser = i % 2 === 0;
    events.push({
      eventId: `${serverId}-ev-${i}`,
      sessionId: 'deck_cd_brain',
      type: isUser ? 'user.message' : 'assistant.text',
      ts: baseTs + i * 1000,
      seq: i + 1,
      epoch: 1,
      payload: isUser
        ? { text: `USER-FROM-${tag}-${i}: long line to give real scrollable timeline height in Chromium test.` }
        : { text: `MSG-FROM-${tag}-${i}: reply body for cross-server resident DOM and scrollTop verification.` },
    });
  }
  return events;
}

describe('aggregate cross-server tab switch (real built Web App in Chromium)', () => {
  it('hot-switches same-name deck_cd_brain across servers with 0 new tickets/WS, identical ChatView DOM, preserved scrollTop/drafts, and prewarmed first visit', { timeout: 60000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const { WebSocketServer } = require('ws') as typeof import('ws');
    const here = dirname(fileURLToPath(import.meta.url));
    const distDir = resolve(here, '../dist');
    expect(existsSync(join(distDir, 'index.html'))).toBe(true);

    const now = Date.now();
    const baseTs = now - 60_000;
    const timelineByServer = new Map<string, Array<Record<string, unknown>>>([
      ['srv-1', buildTimelineEvents('srv-1', baseTs)],
      ['srv-2', buildTimelineEvents('srv-2', baseTs)],
    ]);
    const sessionsByServer = new Map<string, Array<Record<string, unknown>>>([
      ['srv-1', [{
        name: 'deck_cd_brain',
        project_name: 'cd',
        role: 'brain',
        agent_type: 'codex-sdk',
        runtime_type: 'transport',
        state: 'idle',
        label: 'CD',
      }]],
      ['srv-2', [{
        name: 'deck_cd_brain',
        project_name: 'cd',
        role: 'brain',
        agent_type: 'codex-sdk',
        runtime_type: 'transport',
        state: 'idle',
        label: 'CD',
      }]],
    ]);
    const subSessionsByServer = new Map<string, Array<Record<string, unknown>>>([
      ['srv-1', [{
        id: 'sub-srv1-1',
        server_id: 'srv-1',
        type: 'codex-sdk',
        runtime_type: 'transport',
        provider_id: 'codex-sdk',
        label: 'Srv1 Worker',
        parent_session: 'deck_cd_brain',
        created_at: now,
        updated_at: now,
        closed_at: null,
        shell_bin: null,
        cwd: '/srv1/cd',
      }]],
      ['srv-2', [{
        id: 'sub-srv2-1',
        server_id: 'srv-2',
        type: 'codex-sdk',
        runtime_type: 'transport',
        provider_id: 'codex-sdk',
        label: 'Srv2 Worker',
        parent_session: 'deck_cd_brain',
        created_at: now,
        updated_at: now,
        closed_at: null,
        shell_bin: null,
        cwd: '/srv2/cd',
      }]],
    ]);
    const prefs = new Map<string, unknown>([
      [WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
        v: {
          version: 1,
          items: [
            { serverId: 'srv-1', sessionName: 'deck_cd_brain', serverName: 'k1-srv', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 1 },
            { serverId: 'srv-2', sessionName: 'deck_cd_brain', serverName: 'mini', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 2 },
          ],
          lastTarget: { serverId: 'srv-1', sessionName: 'deck_cd_brain' },
        },
        t: now,
      })],
    ]);

    let wsTicketCount = 0;
    const wsConnectionsByServer = new Map<string, number>();
    const historyFetchesByServer = new Map<string, number>();
    const wsMessagesByServer = new Map<string, Array<Record<string, unknown>>>();

    const sendJson = (res: ServerResponse, payload: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload));
    };

    const readBody = (req: IncomingMessage): Promise<string> => new Promise((resolveBody) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    });

    const httpServer = createServer(async (req, res) => {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;
      const method = (req.method ?? 'GET').toUpperCase();

      if (pathname.startsWith('/api/')) {
        if (pathname === '/api/auth/user/me') {
          return sendJson(res, { id: 'user-agg-1', username: 'k1' });
        }
        if (pathname === '/api/auth/user/me/keys') {
          return sendJson(res, { keys: [] });
        }
        if (pathname === '/api/auth/ws-ticket') {
          wsTicketCount += 1;
          return sendJson(res, { ticket: `tok-${wsTicketCount}` });
        }
        if (pathname === '/api/server') {
          return sendJson(res, {
            servers: [
              { id: 'srv-1', name: 'k1-srv', status: 'online', lastHeartbeatAt: now, createdAt: now },
              { id: 'srv-2', name: 'mini', status: 'online', lastHeartbeatAt: now, createdAt: now },
            ],
          });
        }
        if (pathname === '/api/shares') {
          return sendJson(res, { entries: [] });
        }
        if (pathname === '/api/global-task-mode/snapshot') {
          return sendJson(res, { servers: [], tasks: [], brains: [], latestBrainTexts: {}, stats: null });
        }
        if (pathname === '/api/global-task-mode/ticket') {
          return sendJson(res, { ticket: 'gtm-tok' });
        }
        if (pathname.startsWith('/api/preferences/')) {
          const key = decodeURIComponent(pathname.slice('/api/preferences/'.length));
          if (method === 'PUT') {
            const raw = await readBody(req);
            try {
              const parsed = JSON.parse(raw) as { value: unknown };
              prefs.set(key, parsed.value);
            } catch { /* ignore */ }
            return sendJson(res, { ok: true });
          }
          return sendJson(res, { value: prefs.get(key) ?? null });
        }
        const sessMatch = pathname.match(/^\/api\/server\/([^/]+)\/sessions$/);
        if (sessMatch) {
          return sendJson(res, { sessions: sessionsByServer.get(sessMatch[1]!) ?? [] });
        }
        const subMatch = pathname.match(/^\/api\/server\/([^/]+)\/sub-sessions$/);
        if (subMatch) {
          return sendJson(res, { subSessions: subSessionsByServer.get(subMatch[1]!) ?? [] });
        }
        const histMatch = pathname.match(/^\/api\/server\/([^/]+)\/timeline\/history\/full$/);
        if (histMatch) {
          const sid = histMatch[1]!;
          historyFetchesByServer.set(sid, (historyFetchesByServer.get(sid) ?? 0) + 1);
          const events = timelineByServer.get(sid) ?? [];
          return sendJson(res, {
            sessionName: urlObj.searchParams.get('sessionName') ?? 'deck_cd_brain',
            epoch: 1,
            events,
            hasMore: false,
            nextCursor: null,
            status: 'ok',
          });
        }
        if (pathname.includes('/watch/sessions')) {
          return sendJson(res, { sessions: [] });
        }
        return sendJson(res, {});
      }

      const relPath = pathname === '/' ? '/index.html' : pathname;
      const safeRel = normalize(relPath).replace(/^(\.\.[/\\])+/, '');
      let filePath = join(distDir, safeRel);
      if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
        filePath = join(distDir, 'index.html');
      }
      const ext = extname(filePath);
      res.writeHead(200, { 'content-type': MIME_TYPES[ext] ?? 'application/octet-stream' });
      res.end(readFileSync(filePath));
    });

    const wss = new WebSocketServer({ server: httpServer });
    wss.on('connection', (socket, req) => {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
      const match = urlObj.pathname.match(/^\/api\/server\/([^/]+)\/ws$/);
      const serverId = match?.[1] ?? 'unknown';
      wsConnectionsByServer.set(serverId, (wsConnectionsByServer.get(serverId) ?? 0) + 1);
      if (!wsMessagesByServer.has(serverId)) wsMessagesByServer.set(serverId, []);

      socket.send(JSON.stringify({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' }));
      socket.send(JSON.stringify({
        type: 'session_list',
        daemonVersion: '1.0.0',
        sessions: sessionsByServer.get(serverId) ?? [],
      }));

      socket.on('message', (data) => {
        try {
          const msg = JSON.parse(String(data)) as Record<string, unknown>;
          wsMessagesByServer.get(serverId)!.push(msg);
          if (msg.type === 'ping') {
            socket.send(JSON.stringify({ type: 'pong', ts: msg.ts }));
          } else if (msg.type === 'get_session_list') {
            socket.send(JSON.stringify({
              type: 'session_list',
              daemonVersion: '1.0.0',
              sessions: sessionsByServer.get(serverId) ?? [],
            }));
          } else if (msg.type === 'timeline.subscribe') {
            socket.send(JSON.stringify({
              type: 'timeline.history',
              sessionName: msg.sessionName,
              epoch: 1,
              events: timelineByServer.get(serverId) ?? [],
              hasMore: false,
            }));
          }
        } catch { /* ignore */ }
      });
    });

    await new Promise<void>((resolveListen) => httpServer.listen(0, '127.0.0.1', resolveListen));
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    let browser: import('playwright').Browser | null = null;
    try {
      browser = await chromium.launch({
        executablePath,
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
      });
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();

      // Seed authenticated session + workspace aggregate mode BEFORE boot.
      await page.addInitScript(({ origin }) => {
        window.localStorage.setItem('rcc_auth', JSON.stringify({
          baseUrl: origin,
          userId: 'user-agg-1',
        }));
        window.localStorage.setItem('rcc_server', 'srv-1');
        window.localStorage.setItem('rcc_server_name', 'k1-srv');
        window.localStorage.setItem('rcc_session', 'deck_cd_brain');
        window.localStorage.setItem('rcc_workspace_aggregate_active_v1:user-agg-1', '1');
      }, { origin: baseUrl });

      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });

      // Wait for real App + aggregate tabs (click Workspace icon if landed on single server)
      const wsIcon = page.locator('[data-testid="server-icon-workspace"]');
      await wsIcon.waitFor({ state: 'visible', timeout: 20_000 }).catch(() => {
        throw new Error(`Workspace icon not visible; pageErrors=${JSON.stringify(pageErrors)}`);
      });
      if ((await page.locator('[data-testid="workspace-tab-server-srv-1::deck_cd_brain"]').count()) === 0) {
        await wsIcon.click();
      }
      await page.waitForSelector('[data-testid="workspace-tab-server-srv-1::deck_cd_brain"]', { timeout: 20_000 });
      await page.waitForSelector('[data-testid="workspace-tab-server-srv-2::deck_cd_brain"]', { timeout: 20_000 });
      await page.getByText('MSG-FROM-SRV-1-39').first().waitFor({ state: 'visible', timeout: 20_000 });

      // Wait for idle staggered prewarm to connect srv-2 WS and fetch its first-page timeline seed.
      await expect.poll(() => wsConnectionsByServer.get('srv-2') ?? 0, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
      await expect.poll(() => historyFetchesByServer.get('srv-2') ?? 0, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);

      // Capture real srv-1 ChatView DOM node, type draft, and locate scroller center for real mouse wheel scroll.
      const srv1Setup = await page.evaluate(() => {
        const panes = Array.from(document.querySelectorAll('.session-pane')) as HTMLElement[];
        const activePane = panes.find((p) => !p.classList.contains('session-pane-inactive'));
        if (!activePane) return null;
        const scroller = (activePane.querySelector('.chat-messages, .chat-scroll, [data-chat-scroll]') as HTMLElement | null)
          ?? Array.from(activePane.querySelectorAll('div')).find((el) => el.scrollHeight > el.clientHeight + 20) as HTMLElement | undefined;
        const composer = activePane.querySelector('[contenteditable="true"]') as HTMLElement | null;
        (window as unknown as Record<string, unknown>).__srv1ChatNode = scroller ?? null;
        (window as unknown as Record<string, unknown>).__srv1PaneNode = activePane;
        if (composer) {
          composer.focus();
          composer.textContent = 'draft-for-srv-1';
          composer.dispatchEvent(new Event('input', { bubbles: true }));
        }
        const rect = scroller?.getBoundingClientRect();
        return {
          hasScroller: Boolean(scroller),
          scrollHeight: scroller?.scrollHeight ?? 0,
          clientHeight: scroller?.clientHeight ?? 0,
          cx: rect ? rect.left + rect.width / 2 : 0,
          cy: rect ? rect.top + rect.height / 2 : 0,
          hasComposer: Boolean(composer),
        };
      });
      expect(srv1Setup?.hasScroller).toBe(true);
      expect(srv1Setup?.hasComposer).toBe(true);
      await page.mouse.move(srv1Setup!.cx, srv1Setup!.cy);
      await page.mouse.wheel(0, -1400);
      const srv1MaxScroll = srv1Setup!.scrollHeight - srv1Setup!.clientHeight;
      await expect.poll(
        () => page.evaluate(() => ((window as unknown as Record<string, HTMLElement | null>).__srv1ChatNode?.scrollTop ?? -1)),
        { timeout: 5_000 },
      ).toBeLessThan(srv1MaxScroll - 200);
      const srv1TargetScroll = await page.evaluate(() => ((window as unknown as Record<string, HTMLElement | null>).__srv1ChatNode?.scrollTop ?? -1));
      expect(srv1TargetScroll).toBeGreaterThanOrEqual(0);

      // First visit to prewarmed srv-2 tab: measure click -> MSG-FROM-SRV-2-39 visible.
      const firstVisitStart = Date.now();
      await page.locator('[data-testid="workspace-tab-server-srv-2::deck_cd_brain"]').click();
      await page.getByText('MSG-FROM-SRV-2-39').first().waitFor({ state: 'visible', timeout: 5_000 });
      const firstVisitMs = Date.now() - firstVisitStart;

      // Capture real srv-2 ChatView DOM node, type draft, and do a real mouse wheel scroll to a distinct position.
      const srv2Setup = await page.evaluate(() => {
        const panes = Array.from(document.querySelectorAll('.session-pane')) as HTMLElement[];
        const activePane = panes.find((p) => !p.classList.contains('session-pane-inactive'));
        if (!activePane) return null;
        const scroller = (activePane.querySelector('.chat-messages, .chat-scroll, [data-chat-scroll]') as HTMLElement | null)
          ?? Array.from(activePane.querySelectorAll('div')).find((el) => el.scrollHeight > el.clientHeight + 20) as HTMLElement | undefined;
        const composer = activePane.querySelector('[contenteditable="true"]') as HTMLElement | null;
        (window as unknown as Record<string, unknown>).__srv2ChatNode = scroller ?? null;
        (window as unknown as Record<string, unknown>).__srv2PaneNode = activePane;
        if (composer) {
          composer.focus();
          composer.textContent = 'draft-for-srv-2';
          composer.dispatchEvent(new Event('input', { bubbles: true }));
        }
        const rect = scroller?.getBoundingClientRect();
        return {
          hasScroller: Boolean(scroller),
          scrollHeight: scroller?.scrollHeight ?? 0,
          clientHeight: scroller?.clientHeight ?? 0,
          cx: rect ? rect.left + rect.width / 2 : 0,
          cy: rect ? rect.top + rect.height / 2 : 0,
          hasComposer: Boolean(composer),
        };
      });
      expect(srv2Setup?.hasScroller).toBe(true);
      expect(srv2Setup?.hasComposer).toBe(true);
      await page.mouse.move(srv2Setup!.cx, srv2Setup!.cy);
      await page.mouse.wheel(0, -600);
      const srv2MaxScroll = srv2Setup!.scrollHeight - srv2Setup!.clientHeight;
      await expect.poll(
        () => page.evaluate(() => ((window as unknown as Record<string, HTMLElement | null>).__srv2ChatNode?.scrollTop ?? -1)),
        { timeout: 5_000 },
      ).toBeLessThan(srv2MaxScroll - 200);
      const srv2TargetScroll = await page.evaluate(() => ((window as unknown as Record<string, HTMLElement | null>).__srv2ChatNode?.scrollTop ?? -1));
      expect(srv2TargetScroll).toBeGreaterThan(0);
      expect(Math.abs(srv2TargetScroll - srv1TargetScroll)).toBeGreaterThan(100);

      // Snapshot counters right before hot round-trip switches.
      const ticketsBeforeHot = wsTicketCount;
      const ws1BeforeHot = wsConnectionsByServer.get('srv-1') ?? 0;
      const ws2BeforeHot = wsConnectionsByServer.get('srv-2') ?? 0;

      // Hot switch srv-2 -> srv-1 (measure click -> exact original pane node visible with zero remount).
      const hot1Start = Date.now();
      await page.locator('[data-testid="workspace-tab-server-srv-1::deck_cd_brain"]').click();
      await page.waitForFunction(() => {
        const w = window as unknown as Record<string, HTMLElement | null>;
        const pane = w.__srv1PaneNode;
        return Boolean(pane && pane.isConnected && !pane.classList.contains('session-pane-inactive'));
      }, undefined, { timeout: 5_000 });
      const hot1Ms = Date.now() - hot1Start;

      const srv1Check = await page.evaluate(() => {
        const w = window as unknown as Record<string, HTMLElement | null>;
        const pane = w.__srv1PaneNode;
        const scroller = w.__srv1ChatNode;
        const composer = pane?.querySelector('[contenteditable="true"]') as HTMLElement | null;
        const hasConnectingBanner = Boolean(document.querySelector('.conn-banner, .connecting-overlay, [data-testid="connecting-spinner"]'));
        return {
          paneStillActive: Boolean(pane && pane.isConnected && !pane.classList.contains('session-pane-inactive')),
          scrollerStillConnected: Boolean(scroller && scroller.isConnected),
          sameScrollerNode: Boolean(pane && scroller && pane.contains(scroller)),
          scrollTop: scroller?.scrollTop ?? -1,
          draft: composer?.textContent ?? '',
          hasConnectingBanner,
          paneTextHasSrv1: Boolean(pane?.textContent?.includes('FROM-SRV-1-')),
        };
      });
      expect(srv1Check.paneStillActive).toBe(true);
      expect(srv1Check.scrollerStillConnected).toBe(true);
      expect(srv1Check.sameScrollerNode).toBe(true);
      expect(srv1Check.paneTextHasSrv1).toBe(true);
      expect(Math.abs(srv1Check.scrollTop - srv1TargetScroll)).toBeLessThanOrEqual(2);
      expect(srv1Check.draft).toContain('draft-for-srv-1');
      expect(srv1Check.hasConnectingBanner).toBe(false);

      // Hot switch srv-1 -> srv-2 (measure click -> exact original pane node visible with zero remount).
      const hot2Start = Date.now();
      await page.locator('[data-testid="workspace-tab-server-srv-2::deck_cd_brain"]').click();
      await page.waitForFunction(() => {
        const w = window as unknown as Record<string, HTMLElement | null>;
        const pane = w.__srv2PaneNode;
        return Boolean(pane && pane.isConnected && !pane.classList.contains('session-pane-inactive'));
      }, undefined, { timeout: 5_000 });
      const hot2Ms = Date.now() - hot2Start;

      const srv2Check = await page.evaluate(() => {
        const w = window as unknown as Record<string, HTMLElement | null>;
        const pane = w.__srv2PaneNode;
        const scroller = w.__srv2ChatNode;
        const composer = pane?.querySelector('[contenteditable="true"]') as HTMLElement | null;
        const hasConnectingBanner = Boolean(document.querySelector('.conn-banner, .connecting-overlay, [data-testid="connecting-spinner"]'));
        return {
          paneStillActive: Boolean(pane && pane.isConnected && !pane.classList.contains('session-pane-inactive')),
          scrollerStillConnected: Boolean(scroller && scroller.isConnected),
          sameScrollerNode: Boolean(pane && scroller && pane.contains(scroller)),
          scrollTop: scroller?.scrollTop ?? -1,
          draft: composer?.textContent ?? '',
          hasConnectingBanner,
          paneTextHasSrv2: Boolean(pane?.textContent?.includes('FROM-SRV-2-')),
        };
      });
      expect(srv2Check.paneStillActive).toBe(true);
      expect(srv2Check.scrollerStillConnected).toBe(true);
      expect(srv2Check.sameScrollerNode).toBe(true);
      expect(srv2Check.paneTextHasSrv2).toBe(true);
      expect(Math.abs(srv2Check.scrollTop - srv2TargetScroll)).toBeLessThanOrEqual(2);
      expect(srv2Check.draft).toContain('draft-for-srv-2');
      expect(srv2Check.hasConnectingBanner).toBe(false);

      // Zero new ws-tickets and zero new WS handshakes during hot switches.
      expect(wsTicketCount - ticketsBeforeHot).toBe(0);
      expect((wsConnectionsByServer.get('srv-1') ?? 0) - ws1BeforeHot).toBe(0);
      expect((wsConnectionsByServer.get('srv-2') ?? 0) - ws2BeforeHot).toBe(0);

      // Verify identical-catalog transport subscribe/unsubscribe wire isolation across srv-1 / srv-2.
      const srv1UnsubCount = (wsMessagesByServer.get('srv-1') ?? []).filter((m) => m.type === 'chat.unsubscribe' || (m.type === 'transport.unsubscribe')).length;
      const srv2SubCount = (wsMessagesByServer.get('srv-2') ?? []).filter((m) => m.type === 'chat.subscribe' || (m.type === 'transport.subscribe')).length;
      console.log(JSON.stringify({
        realAppSwitchMetrics: {
          firstVisitPrewarmedMs: firstVisitMs,
          hotSwitchToSrv1Ms: hot1Ms,
          hotSwitchToSrv2Ms: hot2Ms,
          ticketDeltaOnHot: wsTicketCount - ticketsBeforeHot,
          ws1DeltaOnHot: (wsConnectionsByServer.get('srv-1') ?? 0) - ws1BeforeHot,
          ws2DeltaOnHot: (wsConnectionsByServer.get('srv-2') ?? 0) - ws2BeforeHot,
          srv1UnsubCount,
          srv2SubCount,
          srv1ScrollTop: srv1Check.scrollTop,
          srv2ScrollTop: srv2Check.scrollTop,
        },
      }));
    } finally {
      await browser?.close();
      wss.close();
      await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()));
    }
  });
});
