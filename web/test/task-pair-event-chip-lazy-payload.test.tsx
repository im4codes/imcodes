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

  it('skips JSON.stringify(payload, null, 2) while collapsed and formats exact redacted payload when details opens', () => {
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

    const { container } = render(
      <TaskPairEventChip
        eventId="evt-1"
        payload={largePayload}
        timestamp={1_700_000_000_000}
      />,
    );

    const hasPrettyStringify = () =>
      stringifySpy.mock.calls.some((args) => args.length >= 3 && args[2] === 2);

    // Collapsed chip: zero pretty JSON.stringify
    expect(hasPrettyStringify()).toBe(false);

    // Expand chip card while leaving raw payload <details> closed: still zero pretty JSON.stringify
    const toggleBtn = container.querySelector('button.task-pair-card-toggle, button[aria-expanded]') as HTMLButtonElement | null;
    expect(toggleBtn).not.toBeNull();
    act(() => {
      fireEvent.click(toggleBtn!);
    });
    const detailsEl = container.querySelector('details.task-pair-card-payload') as HTMLDetailsElement | null;
    expect(detailsEl).not.toBeNull();
    expect(detailsEl!.open).toBe(false);
    expect(hasPrettyStringify()).toBe(false);

    // Opening <details> triggers lazy JSON.stringify and renders redacted payload
    act(() => {
      detailsEl!.open = true;
      fireEvent(detailsEl!, new Event('toggle'));
    });
    expect(hasPrettyStringify()).toBe(true);
    const preText = detailsEl!.querySelector('pre')?.textContent ?? '';
    expect(preText).toContain('Fix thermal regression');
    expect(preText).not.toContain('sk-should-redact');
    expect(preText).toContain('•••');
    expect(preText).not.toContain('tsk_secret_id');
  });
});
