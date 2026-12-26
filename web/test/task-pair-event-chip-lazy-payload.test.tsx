/** @vitest-environment jsdom */
import { act, fireEvent, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => (values ? `${key}:${JSON.stringify(values)}` : key),
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));

import { TaskPairEventChip } from '../src/components/TaskPairEventChip.js';

describe('TaskPairEventChip lazy payload serialization', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('skips JSON.stringify(payload, null, 2) while collapsed, renders <pre> on expand, and memoizes across parent rerenders', () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const largePayload: Record<string, unknown> = {
      taskId: 'tsk_secret_id',
      title: 'Fix thermal regression',
      verb: 'PASS',
      toStatus: 'passed',
      writer: 'auditor',
      apiKey: 'sk-should-redact',
      noticeText: 'All checks passed with big payload ' + 'x'.repeat(2048),
    };

    const { container, rerender } = render(
      <TaskPairEventChip
        eventId="evt-1"
        payload={largePayload}
        timestamp={1_700_000_000_000}
      />,
    );

    const prettyStringifyCount = () =>
      stringifySpy.mock.calls.filter((args) => args.length >= 3 && args[2] === 2).length;

    // Collapsed chip: zero pretty JSON.stringify and no <pre>
    expect(prettyStringifyCount()).toBe(0);
    expect(container.querySelector('details.task-pair-card-payload pre')).toBeNull();

    // Expanding the chip immediately renders <pre> with exact redacted payload (compatible with existing tests)
    const toggleBtn = container.querySelector('button.task-pair-card-toggle, button[aria-expanded]') as HTMLButtonElement | null;
    expect(toggleBtn).not.toBeNull();
    act(() => {
      fireEvent.click(toggleBtn!);
    });
    const detailsEl = container.querySelector('details.task-pair-card-payload') as HTMLDetailsElement | null;
    expect(detailsEl).not.toBeNull();
    expect(prettyStringifyCount()).toBe(1);
    const preText = detailsEl!.querySelector('pre')?.textContent ?? '';
    expect(preText).toContain('Fix thermal regression');
    expect(preText).not.toContain('sk-should-redact');
    expect(preText).toContain('•••');
    expect(preText).not.toContain('tsk_secret_id');

    // Unrelated parent rerender while expanded must NOT re-run JSON.stringify(payload, null, 2)
    rerender(
      <TaskPairEventChip
        eventId="evt-1"
        payload={largePayload}
        timestamp={1_700_000_000_000}
      />,
    );
    expect(prettyStringifyCount()).toBe(1);

    // Toggling <details> open/closed also reuses the memoized payloadJson
    act(() => {
      detailsEl!.open = true;
      fireEvent(detailsEl!, new Event('toggle'));
    });
    expect(prettyStringifyCount()).toBe(1);
  });
});
