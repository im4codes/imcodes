import { expect, test } from '@playwright/test';

test('native Copy preserves a hoisted image reference and a labeled file link', async ({ context, page }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.route('**/api/**', (route) => route.fulfill({ json: { pins: [], tasks: [], records: [] } }));
  await page.goto('/src/fixtures/chat-timeline/index.html?size=smoke&rows=1&pairControls=1');
  await page.waitForFunction(() => window.__chatTimelineHarness?.ready);
  await page.evaluate(() => {
    window.__chatTimelineHarness.setEvents([
      { type: 'user.message', text: '#1:(/repo/example.png) Check this preview.' },
      { type: 'assistant.text', text: 'See [the report](/repo/full/report.pdf).' },
    ].map(({ type, text }, index) => ({
      eventId: `copy-${index}`, sessionId: 'fixture-window-0', type, ts: 1700000000000 + index,
      seq: index + 1, epoch: 1, source: 'daemon', confidence: 'high', payload: { text },
    })));
  });

  const sent = page.locator('.chat-user[data-event-id="copy-0"]');
  await expect(sent.locator('.chat-local-image-preview-caption')).toBeVisible();
  expect(await sent.locator('.chat-path-actions').evaluate((el) => getComputedStyle(el).userSelect)).toBe('all');
  const received = page.locator('.chat-assistant[data-event-id="copy-1"]');
  await expect(received.getByText('the report')).toBeVisible();
  await page.evaluate(() => {
    const range = document.createRange();
    range.setStartBefore(document.querySelector('[data-event-id="copy-0"]')!);
    range.setEndAfter(document.querySelector('[data-event-id="copy-1"]')!);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.keyboard.press('ControlOrMeta+c');
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain('#1:(/repo/example.png)');
  expect(copied).toContain('Check this preview.');
  expect(copied).toContain('See the report (/repo/full/report.pdf).');
  expect(copied).not.toMatch(/⬇|data:image/);
});
