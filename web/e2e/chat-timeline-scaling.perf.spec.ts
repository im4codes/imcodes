import { expect, test, type Page } from '@playwright/test';
import { STREAMING_MARKDOWN_REFRESH_MS } from '../src/streaming-markdown.js';

// Keep the perf samples isolated. Running the two long-session probes in
// parallel on a shared CI runner makes the 8,000-row sample measure worker
// contention instead of renderer growth, which turns the flatness guard flaky.
test.describe.configure({ mode: 'serial' });

/**
 * Does the chat get slower as the conversation gets longer?
 *
 * This is a different question from "is virtual faster than legacy", and it is
 * the one that decides whether a long working session stays usable. A first
 * load happens once; updates happen continuously — a streamed reply is dozens
 * of updates a second, and a busy session appends messages all day. If the cost
 * of one update grows with how much has already been said, the chat degrades
 * the longer it is used, and no ratio against another renderer hides that.
 *
 * So this measures the renderer against ITSELF at increasing session lengths.
 * The pass condition is mostly a shape rather than a budget: per-update work
 * must not scale with how much has already been said.
 */

const FIXTURE = '/src/fixtures/chat-timeline/index.html';

/** Session lengths to compare, in generated presentation rows. */
const SIZES = [500, 2_000, 8_000] as const;

/** Updates per sample. Enough to see past one unlucky frame. */
const UPDATES = 40;

/**
 * Discarded updates before each sample.
 *
 * The first size measured pays for cold JIT of the whole app on that host. On a
 * GitHub runner that was enough to make the SHORTEST session look slower than a
 * 4x longer one (4.70ms at 500 rows against 2.40ms at 2,000) — the baseline was
 * measuring warm-up, not history. That inflated baseline is dangerous rather
 * than merely untidy; see `growthRatio`.
 */
const WARMUP_UPDATES = 25;

/**
 * How much growth across a 16x longer session still counts as flat.
 *
 * Chosen from both states rather than guessed. Measured in Chromium under 4x
 * CPU throttle, per-chunk work from a 500-row session to an 8,000-row one:
 *
 *   with the derivation window     0.60ms -> 1.60ms   (2.7x)
 *   deriving the whole session     0.80ms -> 5.10ms   (6.4x)
 *
 * So the limit has to sit between them. Four leaves the good state half again
 * as much headroom as it needs — these are sub-millisecond medians, where
 * timer granularity and scheduling move a ratio around — while still failing
 * loudly if per-update work goes back to scaling with history.
 */
const FLATNESS_LIMIT = 4;

/**
 * A ratio alone cannot see a uniform slowdown: make every size ten times worse
 * and the shape still looks flat. This is the absolute companion, generous
 * because it has to hold on whatever host CI gives us.
 */
const WORST_CASE_UPDATE_MS = 12;

/**
 * A streamed chunk reaches the DOM within the Markdown refresh interval, not
 * synchronously (ChatMarkdown re-parses a streaming block at most every
 * STREAMING_MARKDOWN_REFRESH_MS; it never shows the un-parsed text meanwhile).
 * The arrival contract is that interval plus this slack: two frames (one for
 * the paint, one for this probe's rAF polling) and some scheduling noise for a
 * shared CI host. Text that never arrives, or arrives far later, still fails.
 */
const ARRIVAL_SLACK_MS = 2 * (1000 / 60) + 30;
const ARRIVAL_LIMIT_MS = STREAMING_MARKDOWN_REFRESH_MS + ARRIVAL_SLACK_MS;

/** Chunks and cadence (25 Hz, a busy reply) of the arrival probe. */
const ARRIVAL_CHUNKS = 30;
const ARRIVAL_CADENCE_MS = 40;

/**
 * Growth across the measured sizes, divided by the FASTEST size rather than the
 * first one.
 *
 * Dividing by the first size lets a slow baseline hide a real regression: if
 * cold-start noise inflates the 500-row sample to 4.70ms, a regressed 8,000-row
 * sample at 15ms scores 3.2x and passes a limit of 4. Taking the minimum makes
 * the comparison conservative in the safe direction — noise on any one point
 * can only make this ratio larger, never smaller, so the guard errs toward
 * complaining rather than toward silence.
 */
function growthRatio(medians: number[]): { ratio: number; baseline: number; largest: number } {
  const baseline = Math.max(Math.min(...medians), 0.01);
  const largest = medians[medians.length - 1]!;
  return { ratio: largest / baseline, baseline, largest };
}

interface UpdateCost {
  medianMs: number;
  p95Ms: number;
  reflected: number;
}

interface StreamingArrival {
  /** Chunks whose text never reached the DOM. */
  missing: number;
  /** Worst append-to-DOM delay over the chunks that arrived. */
  maxLagMs: number;
  medianLagMs: number;
}

interface FixtureNetworkIsolation {
  preferenceRequests: number;
  imageRequests: number;
}

/**
 * Keep the production-renderer benchmark independent of services and public
 * internet that are deliberately absent from its static fixture server.
 *
 * Two fixture inputs otherwise participate in the document's `load` event:
 * ChatView loads the real `show_tool_calls` preference, and generated markdown
 * includes delayed picsum.photos images to exercise layout shifts. Vite preview
 * proxies the preference request to port 8787 (there is no backend in this CI
 * job), while a slow or blocked public image can keep `page.goto(..., load)`
 * pending even though the harness is already rendered and ready. Neither
 * dependency is part of the per-update renderer cost this spec measures.
 *
 * Fulfil both at the browser boundary rather than relaxing navigation or test
 * timeouts. The SVG preserves each generated image's requested dimensions, so
 * image rows still have realistic layout without nondeterministic network I/O.
 */
async function isolateFixtureNetwork(page: Page): Promise<FixtureNetworkIsolation> {
  const observed: FixtureNetworkIsolation = { preferenceRequests: 0, imageRequests: 0 };

  await page.route('**/api/preferences/show_tool_calls', async (route) => {
    observed.preferenceRequests += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ value: true }),
    });
  });

  await page.route('**/api/preferences/non_developer_mode', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ value: 'developer' }),
    });
  });

  await page.route('https://picsum.photos/**', async (route) => {
    observed.imageRequests += 1;
    const match = new URL(route.request().url()).pathname.match(/\/(\d+)\/(\d+)$/u);
    const width = Number(match?.[1] ?? 320);
    const height = Number(match?.[2] ?? 180);
    await route.fulfill({
      status: 200,
      contentType: 'image/svg+xml',
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#111827"/></svg>`,
    });
  });

  return observed;
}

async function waitForHarness(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const harness = (window as unknown as { __chatTimelineHarness?: { ready: boolean } }).__chatTimelineHarness;
    return harness?.ready === true;
  }, undefined, { timeout: 30_000 });
}

/**
 * Cost of one streaming chunk, measured as work on the main thread.
 *
 * Deliberately not update-to-paint: frame cadence on a shared host quantises
 * that to multiples of the refresh interval — 75ms of a 75ms sample can be
 * waiting — which swamps the signal this test looks for. Work is what grows
 * with history if anything does.
 */
async function measureStreamingUpdates(page: Page, updates: number): Promise<UpdateCost> {
  return page.evaluate(async (count) => {
    const harness = (window as unknown as {
      __chatTimelineHarness: {
        appendStreamingChunk(chunk?: string): { eventId: string; length: number };
      };
    }).__chatTimelineHarness;
    const scroller = document.querySelector('.chat-view') as HTMLElement;

    const samples: number[] = [];
    let reflected = 0;
    for (let i = 0; i < count; i++) {
      const marker = ` chunk-${i}`;
      const started = performance.now();
      harness.appendStreamingChunk(marker);
      // Preact commits in a microtask; three turns clears the enqueue plus any
      // cascade a layout effect schedules. The forced layout after it is what
      // makes this a real cost rather than "the render function returned".
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      scroller.getBoundingClientRect();
      samples.push(performance.now() - started);
      if ((scroller.textContent ?? '').includes(marker)) reflected += 1;
    }
    samples.sort((a, b) => a - b);
    return {
      medianMs: samples[Math.floor(samples.length / 2)] ?? 0,
      p95Ms: samples[Math.floor(samples.length * 0.95)] ?? 0,
      reflected: reflected / count,
    };
  }, updates);
}

/**
 * When does each streamed chunk's text reach the DOM?
 *
 * The cost probe above appends back to back and never yields to a timer, so it
 * can only see text that arrives synchronously; the throttled Markdown refresh
 * is a timer. This probe paces chunks like a real stream and polls every frame.
 * Streamed text is cumulative, so a marker being present proves every earlier
 * one arrived: pending markers are checked newest first and all older ones
 * are credited to that same poll.
 */
async function measureStreamingArrival(page: Page, chunks: number, cadenceMs: number, limitMs: number): Promise<StreamingArrival> {
  return page.evaluate(async ({ count, cadence, limit }) => {
    const harness = (window as unknown as {
      __chatTimelineHarness: {
        appendStreamingChunk(chunk?: string): { eventId: string; length: number };
      };
    }).__chatTimelineHarness;
    const scroller = document.querySelector('.chat-view') as HTMLElement;
    const appendedAt: number[] = [];
    const arrivedAt: Array<number | null> = new Array(count).fill(null);
    let seenUpTo = -1;
    const poll = () => {
      const text = scroller.textContent ?? '';
      const now = performance.now();
      for (let j = appendedAt.length - 1; j > seenUpTo; j -= 1) {
        if (!text.includes(` arrival-${j}.`)) continue;
        for (let k = seenUpTo + 1; k <= j; k += 1) arrivedAt[k] = now;
        seenUpTo = j;
        break;
      }
    };
    let polling = true;
    // Observe DOM commits directly so headless Chromium rAF coalescing does not add blind-time.
    const observer = new MutationObserver(() => {
      if (polling) poll();
    });
    observer.observe(scroller, { subtree: true, childList: true, characterData: true });
    const frame = () => { poll(); if (polling) requestAnimationFrame(frame); };
    requestAnimationFrame(frame);
    try {
      for (let i = 0; i < count; i += 1) {
        // '.' terminates the marker (arrival-1. is not a prefix of arrival-10.); display text is trimmed, so no trailing space.
        harness.appendStreamingChunk(` arrival-${i}.`);
        appendedAt.push(performance.now());
        await new Promise((resolve) => setTimeout(resolve, cadence));
      }
      // The tail: nothing more is appended, so only the refresh timer can deliver it.
      const deadline = performance.now() + limit * 3;
      while (seenUpTo < count - 1 && performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      polling = false;
      observer.disconnect();
    }
    poll();
    const lags = arrivedAt.map((at, i) => (at === null ? Number.POSITIVE_INFINITY : at - appendedAt[i]!));
    const arrived = lags.filter((lag) => Number.isFinite(lag)).sort((a, b) => a - b);
    return {
      missing: count - arrived.length,
      maxLagMs: arrived.length ? arrived[arrived.length - 1]! : Number.POSITIVE_INFINITY,
      medianLagMs: arrived.length ? arrived[Math.floor(arrived.length / 2)]! : Number.POSITIVE_INFINITY,
    };
  }, { count: chunks, cadence: cadenceMs, limit: limitMs });
}

/** Cost of a new message arriving, which changes the row count as well. */
async function measureAppendUpdates(page: Page, updates: number): Promise<UpdateCost> {
  return page.evaluate(async (count) => {
    const harness = (window as unknown as {
      __chatTimelineHarness: { appendEvent(options?: { type?: string; text?: string }): string };
    }).__chatTimelineHarness;
    const scroller = document.querySelector('.chat-view') as HTMLElement;

    const samples: number[] = [];
    let reflected = 0;
    for (let i = 0; i < count; i++) {
      const text = `arrival-${i} lorem ipsum dolor sit amet`;
      const started = performance.now();
      harness.appendEvent({ text });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      scroller.getBoundingClientRect();
      samples.push(performance.now() - started);
      if ((scroller.textContent ?? '').includes(`arrival-${i}`)) reflected += 1;
    }
    samples.sort((a, b) => a - b);
    return {
      medianMs: samples[Math.floor(samples.length / 2)] ?? 0,
      p95Ms: samples[Math.floor(samples.length * 0.95)] ?? 0,
      reflected: reflected / count,
    };
  }, updates);
}

test('streaming stays flat as the conversation grows', async ({ page }) => {
  const isolated = await isolateFixtureNetwork(page);
  const results: Array<{ size: number; cost: UpdateCost; arrival: StreamingArrival }> = [];
  for (const size of SIZES) {
    await page.goto(`${FIXTURE}?size=${size}`);
    await waitForHarness(page);
    await measureStreamingUpdates(page, WARMUP_UPDATES); // warm-up, discarded
    const cost = await measureStreamingUpdates(page, UPDATES);
    const arrival = await measureStreamingArrival(page, ARRIVAL_CHUNKS, ARRIVAL_CADENCE_MS, ARRIVAL_LIMIT_MS);
    results.push({ size, cost, arrival });
  }

  const table = results
    .map((r) => `${r.size}: median ${r.cost.medianMs.toFixed(2)}ms p95 ${r.cost.p95Ms.toFixed(2)}ms arrival median ${r.arrival.medianLagMs.toFixed(0)}ms max ${r.arrival.maxLagMs.toFixed(0)}ms`)
    .join('  |  ');
  // eslint-disable-next-line no-console
  console.log(`[streaming] ${table} (arrival limit ${ARRIVAL_LIMIT_MS.toFixed(0)}ms = ${STREAMING_MARKDOWN_REFRESH_MS}ms refresh + slack)`);

  // Text has to reach the DOM: an update that never rendered describes nothing,
  // and a fast cost number for it would be a lie. The synchronous cost above is
  // still measured, but arrival is judged against the throttle contract: every
  // chunk within the refresh interval plus slack, none lost.
  for (const result of results) {
    expect(result.arrival.missing, `${result.size}: streamed chunks that never reached the DOM`).toBe(0);
    expect(
      result.arrival.maxLagMs,
      `${result.size}: worst append-to-DOM delay (refresh interval ${STREAMING_MARKDOWN_REFRESH_MS}ms + slack)`,
    ).toBeLessThanOrEqual(ARRIVAL_LIMIT_MS);
  }
  expect(isolated.preferenceRequests, 'fixture preference reads stayed inside the browser harness').toBe(SIZES.length);
  expect(isolated.imageRequests, 'fixture images stayed inside the browser harness').toBeGreaterThan(0);
  const { ratio, baseline, largest } = growthRatio(results.map((r) => r.cost.medianMs));
  expect(
    ratio,
    `per-chunk work grew from ${baseline.toFixed(2)}ms at its fastest size to ${largest.toFixed(2)}ms at ${SIZES[SIZES.length - 1]} rows`,
  ).toBeLessThanOrEqual(FLATNESS_LIMIT);
  expect(largest, 'per-chunk work in the longest session').toBeLessThanOrEqual(WORST_CASE_UPDATE_MS);
});

test('message arrival stays flat as the conversation grows', async ({ page }) => {
  const isolated = await isolateFixtureNetwork(page);
  const results: Array<{ size: number; cost: UpdateCost }> = [];
  for (const size of SIZES) {
    await page.goto(`${FIXTURE}?size=${size}`);
    await waitForHarness(page);
    await measureAppendUpdates(page, WARMUP_UPDATES); // warm-up, discarded
    results.push({ size, cost: await measureAppendUpdates(page, UPDATES) });
  }

  const table = results
    .map((r) => `${r.size}: median ${r.cost.medianMs.toFixed(2)}ms p95 ${r.cost.p95Ms.toFixed(2)}ms reflected ${(r.cost.reflected * 100).toFixed(0)}%`)
    .join('  |  ');
  // eslint-disable-next-line no-console
  console.log(`[arrival] ${table}`);

  for (const result of results) {
    expect(result.cost.reflected, `${result.size} updates reached the DOM`).toBeGreaterThan(0.9);
  }
  expect(isolated.preferenceRequests, 'fixture preference reads stayed inside the browser harness').toBe(SIZES.length);
  expect(isolated.imageRequests, 'fixture images stayed inside the browser harness').toBeGreaterThan(0);
  const { ratio, baseline, largest } = growthRatio(results.map((r) => r.cost.medianMs));
  expect(
    ratio,
    `per-arrival work grew from ${baseline.toFixed(2)}ms at its fastest size to ${largest.toFixed(2)}ms at ${SIZES[SIZES.length - 1]} rows`,
  ).toBeLessThanOrEqual(FLATNESS_LIMIT);
  expect(largest, 'per-arrival work in the longest session').toBeLessThanOrEqual(WORST_CASE_UPDATE_MS);
});


test('collapsed large tool outputs stay bounded and expand without losing data', async ({ page }) => {
  test.setTimeout(45_000);
  await isolateFixtureNetwork(page);
  await page.goto(`${FIXTURE}?size=smoke&rows=100`);
  await waitForHarness(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const results = [];
  for (const size of [1_024, 128_000, 300_000]) {
    const result = await page.evaluate(async (payloadSize) => {
      const harness = (window as unknown as { __chatTimelineHarness: import('../src/fixtures/chat-timeline/main.js').ChatTimelineHarnessApi }).__chatTimelineHarness;
      const base = { sessionId: 'fixture', epoch: 1, source: 'daemon' as const, confidence: 'high' as const };
      const messages = Array.from({ length: 100 }, (_, i) => ({
        ...base, eventId: `u-${i}`, seq: i + 1, ts: i + 1,
        type: 'user.message' as const, payload: { text: `previous message ${i}` },
      }));
      const call = {
        ...base, eventId: 'call', seq: 101, ts: 101, type: 'tool.call' as const,
        payload: { toolCallId: 'tool-1', tool: 'session_history', input: { kind: 'tool', limit: 100 } },
      };
      const data = { status: 'ok', events: [{ payload: 'x'.repeat(payloadSize) + 'FULL_TOOL_TAIL_7283' }] };
      const settle = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
      const times: number[] = [];
      for (let i = 0; i < 25; i++) {
        const start = performance.now();
        harness.setEvents([...messages, call, {
          ...base, eventId: 'result', seq: 102, ts: 102, type: 'tool.result',
          payload: { toolCallId: 'tool-1', output: { ...data, sample: i } },
        }]);
        await settle();
        document.querySelector('.chat-view')?.getBoundingClientRect();
        if (i >= 5) times.push(performance.now() - start);
        await new Promise(requestAnimationFrame);
      }
      times.sort((a, b) => a - b);
      const fold = document.querySelector('.chat-tool-block-fold')!;
      const collapsedChars = fold.textContent?.length ?? 0;
      const collapsedHasTail = fold.textContent?.includes('FULL_TOOL_TAIL_7283');
      (fold.querySelector('.chat-tool-block-toggle') as HTMLElement).click();
      await settle();
      const expandedHasTail = fold.textContent?.includes('FULL_TOOL_TAIL_7283');
      (fold.querySelector('.chat-tool-block-toggle') as HTMLElement).click();
      await settle();
      return {
        size: payloadSize, collapsedChars, collapsedHasTail, expandedHasTail,
        recollapsedChars: fold.textContent?.length ?? 0,
        medianMs: times[Math.floor(times.length / 2)]!,
        p95Ms: times[Math.floor(times.length * 0.95)]!,
        domChars: document.querySelector('.chat-view')?.textContent?.length ?? 0,
      };
    }, size);
    expect(result.domChars).toBeGreaterThan(0);
    expect(result.collapsedChars).toBeLessThan(4_096);
    expect(result.recollapsedChars).toBeLessThan(4_096);
    expect(result.collapsedHasTail).toBe(false);
    expect(result.expandedHasTail).toBe(true);
    results.push(result);
  }
  console.log('LARGE_TOOL_COST', JSON.stringify(results));
  expect(results[results.length - 1]!.medianMs).toBeLessThanOrEqual(WORST_CASE_UPDATE_MS);
  expect(growthRatio(results.map((r) => r.medianMs)).ratio).toBeLessThanOrEqual(FLATNESS_LIMIT);
});
