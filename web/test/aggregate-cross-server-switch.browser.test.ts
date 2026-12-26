/**
 * @vitest-environment node
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveChromiumExecutable } from './helpers/chromium-executable.js';
import { nodeBuiltinBrowserStubPlugin } from './helpers/esbuild-browser-stubs.js';

describe('aggregate cross-server tab switch (real Chromium)', () => {
  it('switches same-name deck_cd_brain across servers with 0 reconnects, 0 remounts, isolated scroll/drafts, and same-frame latency', { timeout: 45000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) return;

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '..');
    const css = readFileSync(resolve(webDir, 'src/styles.css'), 'utf8');
    const poolPath = resolve(webDir, 'src/aggregate-ws-pool.ts');

    const compiled = await build({
      stdin: {
        contents: `
          import { render } from 'preact';
          import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
          import {
            AggregateWsPool,
            buildAggregateWsAccountScope,
            buildAggregateWsPoolKey,
            buildPaneSessionKey,
            updateAggregateResidentPanes,
          } from ${JSON.stringify(poolPath)};

          const pool = new AggregateWsPool();
          const acct = buildAggregateWsAccountScope('https://im.example', 'u1', null);
          window.__wsCreated = 0;
          window.__mounted = {};
          window.__unmounted = {};
          window.__connectingFlashes = 0;

          function makeMockWs(serverId) {
            window.__wsCreated += 1;
            const handlers = new Set();
            return {
              serverId,
              connected: true,
              connect() { this.connected = true; },
              disconnect() { this.connected = false; handlers.clear(); },
              onMessage(fn) { handlers.add(fn); return () => handlers.delete(fn); },
              onLatency() {},
              requestSessionList() {},
            };
          }

          const TABS = [
            { serverId: 'mini', sessionName: 'deck_cd_brain', label: 'cd (mini)' },
            { serverId: 'mini', sessionName: 'deck_other_brain', label: 'other (mini)' },
            { serverId: 'server', sessionName: 'deck_cd_brain', label: 'cd (server)' },
            { serverId: 'k1-srv', sessionName: 'deck_cd_brain', label: 'cd (k1-srv)' },
          ];
          const VALID_KEYS = new Set(TABS.map((t) => buildPaneSessionKey(t.serverId, t.sessionName)));

          function MockPane({ serverId, sessionName, isActive, ws, connected }) {
            const paneKey = serverId + ':' + sessionName;
            const scrollerRef = useRef(null);
            const draftRef = useRef(null);
            const savedScrollRef = useRef(0);
            useEffect(() => {
              window.__mounted[paneKey] = (window.__mounted[paneKey] || 0) + 1;
              return () => {
                window.__unmounted[paneKey] = (window.__unmounted[paneKey] || 0) + 1;
              };
            }, []);
            useLayoutEffect(() => {
              if (isActive && scrollerRef.current && savedScrollRef.current > 0) {
                scrollerRef.current.scrollTop = savedScrollRef.current;
              }
            }, [isActive]);
            useEffect(() => {
              if (!connected || !ws) window.__connectingFlashes += 1;
            }, [connected, ws]);
            return (
              <div
                class={'session-pane' + (isActive ? '' : ' session-pane-inactive')}
                data-pane-key={paneKey}
                style={{ display: isActive ? 'flex' : 'none', flexDirection: 'column', height: '300px' }}
              >
                <div
                  class="chat-view"
                  ref={scrollerRef}
                  style={{ height: '200px', overflowY: 'auto' }}
                  onScroll={(e) => { if (isActive) savedScrollRef.current = e.currentTarget.scrollTop; }}
                >
                  {Array.from({ length: 40 }, (_, i) => (
                    <div key={i} style={{ height: '28px', flexShrink: 0 }}>{serverId}:{sessionName}:msg-{i}</div>
                  ))}
                </div>
                <textarea ref={draftRef} data-draft-key={paneKey} />
              </div>
            );
          }

          function App() {
            const [active, setActive] = useState(TABS[0]);
            const [connected, setConnected] = useState(true);
            const [residents, setResidents] = useState(() =>
              updateAggregateResidentPanes([], active, VALID_KEYS, 8),
            );
            const activeRef = useRef(active);
            const wsByKeyRef = useRef(new Map());

            const getWs = (serverId) => {
              const key = buildAggregateWsPoolKey(acct, serverId, null);
              const existing = pool.get(key);
              if (existing) return existing.ws;
              const entry = pool.acquire({
                key,
                serverId,
                accountScopeKey: acct,
                maxEntries: 6,
                create: () => makeMockWs(serverId),
              });
              pool.park(key, { sessionsLoaded: true, daemonOnline: true }, 6);
              wsByKeyRef.current.set(key, entry.ws);
              return entry.ws;
            };

            const selectTab = (tab) => {
              const t0 = performance.now();
              const prev = activeRef.current;
              if (prev.serverId !== tab.serverId) {
                const prevKey = buildAggregateWsPoolKey(acct, prev.serverId, null);
                pool.park(prevKey, { sessionsLoaded: true, daemonOnline: true }, 6);
                const nextKey = buildAggregateWsPoolKey(acct, tab.serverId, null);
                const acquired = pool.acquire({
                  key: nextKey,
                  serverId: tab.serverId,
                  accountScopeKey: acct,
                  maxEntries: 6,
                  create: () => makeMockWs(tab.serverId),
                });
                setConnected(acquired.ws.connected);
              }
              activeRef.current = tab;
              setActive(tab);
              setResidents((r) => updateAggregateResidentPanes(r, tab, VALID_KEYS, 8));
              return t0;
            };

            useLayoutEffect(() => {
              window.__lastSwitchDone?.(performance.now());
            }, [active]);

            window.__switchTo = (idx) => new Promise((resolve) => {
              let t0 = 0;
              window.__lastSwitchDone = (t1) => resolve(t1 - t0);
              t0 = selectTab(TABS[idx]);
            });

            // Warm all 3 servers up front (simulating idle preconnect + resident mount)
            useEffect(() => {
              for (const t of TABS) {
                getWs(t.serverId);
              }
              setResidents((r) => {
                let next = r;
                for (const t of TABS) next = updateAggregateResidentPanes(next, t, VALID_KEYS, 8);
                next = updateAggregateResidentPanes(next, TABS[0], VALID_KEYS, 8);
                return next;
              });
            }, []);

            return (
              <div class="layout" style={{ width: '400px', height: '400px' }}>
                {residents.map((item) => {
                  const ws = getWs(item.serverId);
                  const isAct = item.serverId === active.serverId && item.sessionName === active.sessionName;
                  return (
                    <MockPane
                      key={item.key}
                      serverId={item.serverId}
                      sessionName={item.sessionName}
                      isActive={isAct}
                      ws={ws}
                      connected={isAct ? connected : ws.connected}
                    />
                  );
                })}
              </div>
            );
          }

          render(<App />, document.getElementById('app'));
        `,
        resolveDir: webDir,
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      jsx: 'automatic',
      jsxImportSource: 'preact',
      platform: 'browser',
      loader: { '.css': 'empty' },
      plugins: [nodeBuiltinBrowserStubPlugin()],
    });

    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 400, height: 500 } });
      await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body><div id="app"></div></body></html>`);
      await page.addScriptTag({ content: compiled.outputFiles[0].text });
      await page.waitForSelector('[data-pane-key="k1-srv:deck_cd_brain"]', { state: 'attached' });

      const metrics = await page.evaluate(async () => {
        const w = window as unknown as {
          __switchTo: (idx: number) => Promise<number>;
          __wsCreated: number;
          __mounted: Record<string, number>;
          __unmounted: Record<string, number>;
          __connectingFlashes: number;
        };
        const wsBefore = w.__wsCreated;

        // Set distinct scroll positions and composer drafts on all 3 same-name deck_cd_brain panes
        const setPaneState = (key: string, scrollTop: number, draft: string) => {
          const pane = document.querySelector(`[data-pane-key="${key}"]`)!;
          const scroller = pane.querySelector('.chat-view') as HTMLDivElement;
          scroller.scrollTop = scrollTop;
          scroller.dispatchEvent(new Event('scroll'));
          (pane.querySelector('textarea') as HTMLTextAreaElement).value = draft;
        };
        setPaneState('mini:deck_cd_brain', 240, 'draft-mini');
        await w.__switchTo(2);
        setPaneState('server:deck_cd_brain', 420, 'draft-server');
        await w.__switchTo(3);
        setPaneState('k1-srv:deck_cd_brain', 120, 'draft-k1');

        // Measure same-server switch (mini:deck_cd_brain -> mini:deck_other_brain)
        await w.__switchTo(0);
        const sameServerMs = await w.__switchTo(1);

        // Measure hot cross-server switches (mini -> server -> k1-srv -> mini)
        await w.__switchTo(0);
        const getPaneState = (key: string) => {
          const pane = document.querySelector(`[data-pane-key="${key}"]`)!;
          return {
            scrollTop: (pane.querySelector('.chat-view') as HTMLDivElement).scrollTop,
            draft: (pane.querySelector('textarea') as HTMLTextAreaElement).value,
          };
        };
        const cross1Ms = await w.__switchTo(2);
        const serverState = getPaneState('server:deck_cd_brain');
        const cross2Ms = await w.__switchTo(3);
        const k1State = getPaneState('k1-srv:deck_cd_brain');
        const cross3Ms = await w.__switchTo(0);
        const miniState = getPaneState('mini:deck_cd_brain');

        return {
          wsCreatedDuringSwitch: w.__wsCreated - wsBefore,
          mounted: w.__mounted,
          unmounted: w.__unmounted,
          connectingFlashes: w.__connectingFlashes,
          sameServerMs,
          crossMs: [cross1Ms, cross2Ms, cross3Ms],
          miniState,
          serverState,
          k1State,
        };
      });

      // Log measured timing comparison for validation report
      console.log('SWITCH_BENCHMARK:', JSON.stringify(metrics));

      expect(metrics.wsCreatedDuringSwitch).toBe(0);
      expect(metrics.connectingFlashes).toBe(0);
      expect(Object.keys(metrics.unmounted)).toHaveLength(0);
      expect(metrics.mounted['mini:deck_cd_brain']).toBe(1);
      expect(metrics.mounted['server:deck_cd_brain']).toBe(1);
      expect(metrics.mounted['k1-srv:deck_cd_brain']).toBe(1);
      expect(metrics.miniState).toEqual({ scrollTop: 240, draft: 'draft-mini' });
      expect(metrics.serverState).toEqual({ scrollTop: 420, draft: 'draft-server' });
      expect(metrics.k1State).toEqual({ scrollTop: 120, draft: 'draft-k1' });
      expect(metrics.sameServerMs).toBeLessThan(50);
      for (const ms of metrics.crossMs) {
        expect(ms).toBeLessThan(50);
      }
    } finally {
      await browser.close();
    }
  });
});
