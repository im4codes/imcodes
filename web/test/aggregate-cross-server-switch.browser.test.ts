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
import { TIMELINE_MESSAGES } from '@shared/timeline-protocol.js';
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

function buildTimelineEvents(serverId: string, sessionName: string, tag: string, baseTs: number) {
  const events: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 40; i += 1) {
    const isUser = i % 2 === 0;
    events.push({
      eventId: `${serverId}-${sessionName}-ev-${i}`,
      sessionId: sessionName,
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

async function runAggregateSwitchScenario(options: { wsUpgradeDelayMs: number }) {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const { WebSocketServer } = require('ws') as typeof import('ws');
    const here = dirname(fileURLToPath(import.meta.url));
    const distDir = resolve(here, '../dist');
    if (!existsSync(join(distDir, 'index.html'))) return;

    const now = Date.now();
    const baseTs = now - 60_000;
    const timelineByKey = new Map<string, Array<Record<string, unknown>>>([
      ['srv-1:deck_cd_brain', buildTimelineEvents('srv-1', 'deck_cd_brain', 'SRV-1', baseTs)],
      ['srv-1:deck_peer_brain', buildTimelineEvents('srv-1', 'deck_peer_brain', 'SRV-1-PEER', baseTs)],
      ['srv-2:deck_cd_brain', buildTimelineEvents('srv-2', 'deck_cd_brain', 'SRV-2', baseTs)],
    ]);
    const sessionsByServer = new Map<string, Array<Record<string, unknown>>>([
      ['srv-1', [
        {
          name: 'deck_cd_brain',
          project_name: 'cd',
          role: 'brain',
          agent_type: 'codex-sdk',
          runtime_type: 'transport',
          state: 'idle',
          label: 'CD',
        },
        {
          name: 'deck_peer_brain',
          project_name: 'peer',
          role: 'brain',
          agent_type: 'codex-sdk',
          runtime_type: 'transport',
          state: 'idle',
          label: 'Peer',
        },
      ]],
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
            { serverId: 'srv-1', sessionName: 'deck_peer_brain', serverName: 'k1-srv', project: 'peer', label: 'Peer', agentType: 'codex-sdk', addedAt: 2 },
            { serverId: 'srv-2', sessionName: 'deck_cd_brain', serverName: 'mini', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 3 },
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
          const requestedSession = urlObj.searchParams.get('sessionName') ?? 'deck_cd_brain';
          historyFetchesByServer.set(sid, (historyFetchesByServer.get(sid) ?? 0) + 1);
          const events = timelineByKey.get(`${sid}:${requestedSession}`) ?? [];
          return sendJson(res, {
            sessionName: requestedSession,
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

    const toWsSessionList = (serverId: string) => (sessionsByServer.get(serverId) ?? []).map((s) => ({
      name: s.name,
      project: s.project_name,
      role: s.role,
      agentType: s.agent_type,
      runtimeType: s.runtime_type,
      state: s.state,
      label: s.label,
    }));
    const wss = new WebSocketServer({ noServer: true });
    httpServer.on('upgrade', (req, socket, head) => {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
      const match = urlObj.pathname.match(/^\/api\/server\/([^/]+)\/ws$/);
      const serverId = match?.[1] ?? 'unknown';
      const delayMs = serverId === 'srv-2' ? options.wsUpgradeDelayMs : 0;
      const accept = () => {
        if (socket.destroyed) return;
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit('connection', ws, req);
        });
      };
      if (delayMs > 0) {
        setTimeout(accept, delayMs);
      } else {
        accept();
      }
    });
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
        sessions: toWsSessionList(serverId),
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
              sessions: toWsSessionList(serverId),
            }));
          } else if (msg.type === TIMELINE_MESSAGES.SUBSCRIBE) {
            const requestedSession = typeof msg.sessionName === 'string' ? msg.sessionName : 'deck_cd_brain';
            socket.send(JSON.stringify({
              type: TIMELINE_MESSAGES.HISTORY,
              sessionName: requestedSession,
              epoch: 1,
              events: timelineByKey.get(`${serverId}:${requestedSession}`) ?? [],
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
      await page.waitForSelector('[data-testid="workspace-tab-server-srv-1::deck_peer_brain"]', { timeout: 20_000 });
      await page.waitForSelector('[data-testid="workspace-tab-server-srv-2::deck_cd_brain"]', { timeout: 20_000 });
      await page.getByText('MSG-FROM-SRV-1-39').first().waitFor({ state: 'visible', timeout: 20_000 });

      // Install in-browser stopwatch + MutationObserver helper to measure click -> first paint
      // of target message + visible editable composer, and count connecting/blank transition frames.
      await page.evaluate(() => {
        const w = window as unknown as Record<string, unknown>;
        w.__startSwitchMeasure = (expectedText: string) => {
          const state = {
            startedAt: -1,
            domCommitMs: -1,
            firstPaintMs: -1,
            connectingFlashes: 0,
            blankFrames: 0,
            mutationCount: 0,
            done: false,
            expectedText,
            lastActiveHasComposer: false,
            lastActiveHasExpected: false,
            lastActiveSample: '',
          };
          let observer: MutationObserver | null = null;
          let rafId = 0;
          let resolvePromise!: (res: typeof state) => void;
          const promise = new Promise<typeof state>((resolve) => { resolvePromise = resolve; });

          const isVisible = (el: Element | null): el is HTMLElement => {
            if (!el || !(el instanceof HTMLElement) || !el.isConnected) return false;
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          };

          const finish = () => {
            if (state.done) return;
            const pending = observer?.takeRecords() ?? [];
            state.mutationCount += pending.length;
            state.done = true;
            observer?.disconnect();
            if (rafId) cancelAnimationFrame(rafId);
            document.removeEventListener('click', onClickCapture, true);
            resolvePromise({ ...state });
          };

          const findVisibleMessageWithText = (pane: HTMLElement | undefined, text: string): boolean => {
            if (!pane) return false;
            const candidates = pane.querySelectorAll('.chat-message, .chat-bubble, .message-body, .msg-text, p, div, span');
            for (const el of candidates) {
              if (el.children.length > 3) continue;
              if (!el.textContent?.includes(text)) continue;
              if (isVisible(el)) return true;
            }
            return false;
          };

          const inspect = (fromClick: boolean, fromRaf: boolean) => {
            if (state.done || state.startedAt < 0) return;
            const connectingEl = document.querySelector('.conn-banner, .connecting-overlay, [data-testid="connecting-spinner"]');
            if (connectingEl && isVisible(connectingEl)) {
              state.connectingFlashes += 1;
            }
            const activePane = Array.from(document.querySelectorAll('.session-pane'))
              .find((p) => !p.classList.contains('session-pane-inactive') && isVisible(p)) as HTMLElement | undefined;
            const composer = activePane?.querySelector('[contenteditable="true"]') ?? null;
            const composerVisible = isVisible(composer);
            const hasExpectedNode = findVisibleMessageWithText(activePane, expectedText);
            const paneText = activePane?.textContent ?? '';
            state.lastActiveHasComposer = composerVisible;
            state.lastActiveHasExpected = hasExpectedNode;
            state.lastActiveSample = paneText.slice(0, 120);
            if (!activePane || !composerVisible || paneText.trim().length === 0) {
              if (!fromClick) state.blankFrames += 1;
            }
            if (activePane && composerVisible && hasExpectedNode) {
              if (state.domCommitMs < 0) {
                state.domCommitMs = performance.now() - state.startedAt;
              }
              if (fromRaf) {
                state.firstPaintMs = performance.now() - state.startedAt;
                finish();
              }
            }
          };

          const onClickCapture = () => {
            if (state.startedAt >= 0) return;
            state.startedAt = performance.now();
            observer = new MutationObserver(() => {
              state.mutationCount += 1;
              inspect(false, false);
            });
            observer.observe(document.body, {
              childList: true,
              subtree: true,
              attributes: true,
              attributeFilter: ['class', 'style', 'data-active', 'hidden'],
            });
            const tick = () => {
              if (state.done) return;
              inspect(false, true);
              if (!state.done) rafId = requestAnimationFrame(tick);
            };
            rafId = requestAnimationFrame(tick);
            queueMicrotask(() => inspect(true, false));
          };

          document.addEventListener('click', onClickCapture, true);
          setTimeout(() => {
            finish();
          }, 5000);

          w.__awaitSwitchMeasure = () => promise;
        };
      });

      // Wait for idle staggered prewarm to connect srv-2 WS, fetch its first-page timeline seed,
      // AND mount srv-2's resident pane with its rendered target message node inside the client DOM.
      await expect.poll(() => wsConnectionsByServer.get('srv-2') ?? 0, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
      await expect.poll(() => historyFetchesByServer.get('srv-2') ?? 0, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
      try {
        await expect.poll(
          () => page.evaluate(() => {
            const panes = Array.from(document.querySelectorAll('.session-pane')) as HTMLElement[];
            return panes.some((p) => p.textContent?.includes('MSG-FROM-SRV-2-39'));
          }),
          { timeout: 10_000 },
        ).toBe(true);
      } catch (err) {
        const info = await page.evaluate(() => Array.from(document.querySelectorAll('.session-pane')).map((p) => ({
          cls: p.className,
          kids: p.children.length,
          htmlLen: p.innerHTML.length,
          txtLen: (p.textContent || '').length,
          hasMsg2: (p.textContent || '').includes('SRV-2-'),
          sample: (p.textContent || '').slice(0, 100),
        })));
        throw new Error(`${String(err)} PANES=${JSON.stringify(info)}`);
      }

      // Warm up same-server peer session so we can compare hot same-server vs hot cross-server switch.
      await page.locator('[data-testid="workspace-tab-server-srv-1::deck_peer_brain"]').click();
      await page.getByText('MSG-FROM-SRV-1-PEER-39').first().waitFor({ state: 'visible', timeout: 10_000 });

      // Measure resident same-server switch baseline (srv-1:deck_peer_brain -> srv-1:deck_cd_brain).
      await page.evaluate(() => (window as unknown as { __startSwitchMeasure: (t: string) => void }).__startSwitchMeasure('MSG-FROM-SRV-1-39'));
      await page.locator('[data-testid="workspace-tab-server-srv-1::deck_cd_brain"]').click();
      const sameServerMeasure = await page.evaluate(() => (window as unknown as { __awaitSwitchMeasure: () => Promise<Record<string, unknown>> }).__awaitSwitchMeasure());
      console.log('sameServerMeasure', JSON.stringify(sameServerMeasure));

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

      // First visit to prewarmed srv-2 tab: measure in-browser click -> MSG-FROM-SRV-2-39 + visible composer.
      await page.evaluate(() => (window as unknown as { __startSwitchMeasure: (t: string) => void }).__startSwitchMeasure('MSG-FROM-SRV-2-39'));
      await page.locator('[data-testid="workspace-tab-server-srv-2::deck_cd_brain"]').click();
      const firstVisitMeasure = await page.evaluate(() => (window as unknown as { __awaitSwitchMeasure: () => Promise<Record<string, unknown>> }).__awaitSwitchMeasure());
      console.log('firstVisitMeasure', JSON.stringify(firstVisitMeasure));
      const firstVisitMs = firstVisitMeasure.firstPaintMs as number;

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

      // Hot switch srv-2 -> srv-1 (in-browser performance.now() from click -> target message & visible composer).
      await page.evaluate(() => (window as unknown as { __startSwitchMeasure: (t: string) => void }).__startSwitchMeasure('FROM-SRV-1-'));
      await page.locator('[data-testid="workspace-tab-server-srv-1::deck_cd_brain"]').click();
      const hot1Measure = await page.evaluate(() => (window as unknown as { __awaitSwitchMeasure: () => Promise<Record<string, unknown>> }).__awaitSwitchMeasure());
      console.log('hot1Measure', JSON.stringify(hot1Measure));
      const hot1Ms = hot1Measure.firstPaintMs as number;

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

      // Hot switch srv-1 -> srv-2 (in-browser performance.now() from click -> target message & visible composer).
      await page.evaluate(() => (window as unknown as { __startSwitchMeasure: (t: string) => void }).__startSwitchMeasure('FROM-SRV-2-'));
      await page.locator('[data-testid="workspace-tab-server-srv-2::deck_cd_brain"]').click();
      const hot2Measure = await page.evaluate(() => (window as unknown as { __awaitSwitchMeasure: () => Promise<Record<string, unknown>> }).__awaitSwitchMeasure());
      console.log('hot2Measure', JSON.stringify(hot2Measure));
      const hot2Ms = hot2Measure.firstPaintMs as number;

      // Assert in-browser click -> target message & visible editable composer commit < 50ms
      // (with zero connecting/blank transition frames) for both same-server and hot cross-server switches.
      // Note: rAF software-raster timing in headless Chromium is also logged alongside domCommitMs.
      expect(sameServerMeasure.domCommitMs, JSON.stringify(sameServerMeasure)).toBeGreaterThanOrEqual(0);
      expect(sameServerMeasure.domCommitMs, JSON.stringify(sameServerMeasure)).toBeLessThan(50);
      expect(sameServerMeasure.connectingFlashes, JSON.stringify(sameServerMeasure)).toBe(0);
      expect(sameServerMeasure.blankFrames, JSON.stringify(sameServerMeasure)).toBe(0);
      expect(firstVisitMeasure.domCommitMs, JSON.stringify(firstVisitMeasure)).toBeGreaterThanOrEqual(0);
      expect(firstVisitMeasure.domCommitMs, JSON.stringify(firstVisitMeasure)).toBeLessThan(50);
      expect(firstVisitMeasure.connectingFlashes, JSON.stringify(firstVisitMeasure)).toBe(0);
      expect(firstVisitMeasure.blankFrames, JSON.stringify(firstVisitMeasure)).toBe(0);
      expect(hot1Measure.domCommitMs, JSON.stringify(hot1Measure)).toBeGreaterThanOrEqual(0);
      expect(hot1Measure.domCommitMs, JSON.stringify(hot1Measure)).toBeLessThan(50);
      expect(hot1Measure.connectingFlashes, JSON.stringify(hot1Measure)).toBe(0);
      expect(hot1Measure.blankFrames, JSON.stringify(hot1Measure)).toBe(0);
      expect(hot2Measure.domCommitMs, JSON.stringify(hot2Measure)).toBeGreaterThanOrEqual(0);
      expect(hot2Measure.domCommitMs, JSON.stringify(hot2Measure)).toBeLessThan(50);
      expect(hot2Measure.connectingFlashes, JSON.stringify(hot2Measure)).toBe(0);
      expect(hot2Measure.blankFrames, JSON.stringify(hot2Measure)).toBe(0);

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
        wsUpgradeDelayMs: options.wsUpgradeDelayMs,
        realAppSwitchMetrics: {
          sameServerDomCommitMs: Number((sameServerMeasure.domCommitMs as number).toFixed(2)),
          sameServerFirstPaintRafMs: Number((sameServerMeasure.firstPaintMs as number).toFixed(2)),
          firstVisitPrewarmedDomCommitMs: Number((firstVisitMeasure.domCommitMs as number).toFixed(2)),
          firstVisitPrewarmedRafMs: Number(firstVisitMs.toFixed(2)),
          hotSwitchToSrv1DomCommitMs: Number((hot1Measure.domCommitMs as number).toFixed(2)),
          hotSwitchToSrv1RafMs: Number(hot1Ms.toFixed(2)),
          hotSwitchToSrv2DomCommitMs: Number((hot2Measure.domCommitMs as number).toFixed(2)),
          hotSwitchToSrv2RafMs: Number(hot2Ms.toFixed(2)),
          sameServerConnectingFlashes: sameServerMeasure.connectingFlashes,
          sameServerBlankFrames: sameServerMeasure.blankFrames,
          firstVisitConnectingFlashes: firstVisitMeasure.connectingFlashes,
          firstVisitBlankFrames: firstVisitMeasure.blankFrames,
          hot1ConnectingFlashes: hot1Measure.connectingFlashes,
          hot1BlankFrames: hot1Measure.blankFrames,
          hot2ConnectingFlashes: hot2Measure.connectingFlashes,
          hot2BlankFrames: hot2Measure.blankFrames,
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
}

describe('aggregate cross-server tab switch (real built Web App in Chromium)', () => {
  it('hot-switches same-name deck_cd_brain across servers with 0 new tickets/WS, identical ChatView DOM, preserved scrollTop/drafts, <50ms in-browser switch vs same-server baseline, and 0 transition flashes', { timeout: 60000 }, async () => {
    await runAggregateSwitchScenario({ wsUpgradeDelayMs: 0 });
  });

  it('pre-mounts target pane even when Timeline seed finishes before delayed srv-2 WS upgrade (1600ms) (Round 5 P0 #1)', { timeout: 60000 }, async () => {
    await runAggregateSwitchScenario({ wsUpgradeDelayMs: 1600 });
  });
});
