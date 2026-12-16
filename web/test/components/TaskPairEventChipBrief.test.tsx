/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskPairBriefResponse } from '@shared/task-pair-brief.js';

const fetchServerTaskPairBriefMock = vi.fn<
  (serverId: string, taskId: string, opts?: { signal?: AbortSignal }) => Promise<TaskPairBriefResponse>
>();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => (values ? `${key}:${JSON.stringify(values)}` : key),
    i18n: { language: 'en' },
  }),
}));

vi.mock('../../src/components/ChatMarkdown.js', () => ({
  ChatMarkdown: ({ text }: { text: string }) => <div data-testid="mock-markdown">{text}</div>,
}));

vi.mock('../../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/api.js')>();
  return {
    ...actual,
    fetchServerTaskPairBrief: (...args: Parameters<typeof fetchServerTaskPairBriefMock>) =>
      fetchServerTaskPairBriefMock(...args),
  };
});

import { TaskPairEventChip } from '../../src/components/TaskPairEventChip.js';
import { TaskPairBrief } from '../../src/components/TaskPairBrief.js';
import {
  receiveTaskPairBrief,
  resetTaskPairBriefStoreForTests,
  setTaskPairBriefRequester,
} from '../../src/task-pair-brief-store.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('TaskPairEventChip expanded Brief and Checklist integration', () => {
  beforeEach(() => {
    resetTaskPairBriefStoreForTests();
    fetchServerTaskPairBriefMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    resetTaskPairBriefStoreForTests();
    vi.restoreAllMocks();
  });

  it('renders TaskPairBrief inside expanded non-aggregate TaskPairEventChip and keeps collapsed chip free of it', async () => {
    const request = vi.fn();
    setTaskPairBriefRequester(request);
    const view = render(
      <TaskPairEventChip
        eventId="evt-chip-1"
        serverId="srv-1"
        payload={{
          taskId: 'tsk_chip_1',
          title: 'Show Brief and Check inside chip',
          writer: 'daemon',
          verb: 'DISPATCH',
          toStatus: 'working',
          briefRevision: 'rev-chip-1',
          checklist: { total: 2, implemented: 1, audited: 0 },
        }}
      />,
    );

    expect(view.container.querySelector('[data-testid="task-pair-brief-tsk_chip_1"]')).toBeNull();
    expect(request).not.toHaveBeenCalled();

    const chipBtn = view.container.querySelector<HTMLButtonElement>('.task-pair-card-toggle')!;
    fireEvent.click(chipBtn);

    const briefSection = view.container.querySelector('[data-testid="task-pair-brief-tsk_chip_1"]')!;
    expect(briefSection).not.toBeNull();
    expect(briefSection.querySelector('.task-pair-brief-checklist-label')?.textContent).toBe('taskPair.checklist_toggle');
    expect(briefSection.querySelector('.task-pair-brief-checklist-summary')?.textContent).toBe('1/2 : 0/2');
    expect(request).not.toHaveBeenCalled();

    const checklistToggle = briefSection.querySelector<HTMLButtonElement>('.task-pair-brief-checklist-toggle')!;
    fireEvent.click(checklistToggle);
    expect(request).toHaveBeenCalledWith('tsk_chip_1');

    receiveTaskPairBrief('tsk_chip_1', 'rev-chip-1', 'Summary explanation\n- [x][ ] First item\n- [ ][ ] Second item');
    await waitFor(() => expect(briefSection.querySelectorAll('.task-pair-brief-checklist-row')).toHaveLength(2));

    fireEvent.click(briefSection.querySelector<HTMLButtonElement>('.task-pair-brief-toggle')!);
    expect(briefSection.querySelector('[data-testid="mock-markdown"]')?.textContent).toBe('Summary explanation');

    fireEvent.click(briefSection.querySelector<HTMLButtonElement>('.task-pair-brief-collapse-bottom')!);
    expect(briefSection.querySelector('[data-testid="mock-markdown"]')).toBeNull();
    expect(view.container.querySelector('.task-pair-card-body')).not.toBeNull();
  });

  it('does not render TaskPairBrief for aggregate TaskPairEventChip even when serverId is provided', () => {
    const view = render(
      <TaskPairEventChip
        eventId="evt-agg-1"
        serverId="srv-1"
        payload={{
          taskId: 'agg:srv-1',
          aggregate: true,
          title: 'Aggregated notice',
          writer: 'daemon',
          verb: 'WORKING',
          toStatus: 'working',
        }}
      />,
    );
    fireEvent.click(view.container.querySelector<HTMLButtonElement>('.task-pair-card-toggle')!);
    expect(view.container.querySelector('[data-testid^="task-pair-brief-"]')).toBeNull();
  });

  it('resolves the newest checklist and briefRevision across mergedEvents', () => {
    const view = render(
      <TaskPairEventChip
        eventId="evt-merged-2"
        serverId="srv-1"
        payload={{
          taskId: 'tsk_merged_1',
          title: 'Merged pair',
          writer: 'daemon',
          verb: 'CHECK',
          toStatus: 'working',
        }}
        mergedEvents={[
          {
            eventId: 'evt-merged-1',
            ts: 1000,
            payload: {
              taskId: 'tsk_merged_1',
              writer: 'daemon',
              verb: 'DISPATCH',
              toStatus: 'working',
              briefRevision: 'rev-old',
              checklist: { total: 3, implemented: 0, audited: 0 },
            },
          },
          {
            eventId: 'evt-merged-2',
            ts: 2000,
            payload: {
              taskId: 'tsk_merged_1',
              writer: 'executor-1',
              verb: 'CHECK',
              toStatus: 'working',
              briefRevision: 'rev-new',
              checklist: { total: 3, implemented: 2, audited: 0 },
            },
          },
        ]}
      />,
    );
    fireEvent.click(view.container.querySelector<HTMLButtonElement>('.task-pair-card-toggle')!);
    const briefSection = view.container.querySelector('[data-testid="task-pair-brief-tsk_merged_1"]')!;
    expect(briefSection.querySelector('.task-pair-brief-checklist-summary')?.textContent).toBe('2/3 : 0/3');
  });

  it('falls back to fetchServerTaskPairBrief when briefRevision is missing and deduplicates concurrent mounts', async () => {
    const d = deferred<TaskPairBriefResponse>();
    fetchServerTaskPairBriefMock.mockReturnValueOnce(d.promise);

    const a = render(<TaskPairBrief taskId="tsk_http_1" serverId="srv-1" />);
    const b = render(<TaskPairBrief taskId="tsk_http_1" serverId="srv-1" />);

    expect(fetchServerTaskPairBriefMock).not.toHaveBeenCalled();

    fireEvent.click(a.container.querySelector<HTMLButtonElement>('.task-pair-brief-checklist-toggle')!);
    fireEvent.click(b.container.querySelector<HTMLButtonElement>('.task-pair-brief-toggle')!);

    expect(fetchServerTaskPairBriefMock).toHaveBeenCalledTimes(1);
    expect(fetchServerTaskPairBriefMock).toHaveBeenCalledWith('srv-1', 'tsk_http_1', expect.objectContaining({ signal: expect.any(AbortSignal) }));

    d.resolve({
      ok: true,
      taskId: 'tsk_http_1',
      brief: 'HTTP Body\n- [x][ ] Done 1\n- [x][x] Done 2',
      briefRevision: 'rev-http-1',
      checklist: { total: 2, implemented: 2, audited: 1 },
    });

    await waitFor(() => {
      expect(a.container.querySelectorAll('.task-pair-brief-checklist-row')).toHaveLength(2);
      expect(a.container.querySelector('.task-pair-brief-checklist-summary')?.textContent).toBe('2/2 : 1/2');
      expect(b.container.querySelector('[data-testid="mock-markdown"]')?.textContent).toBe('HTTP Body');
    });
  });

  it('aborts in-flight HTTP fetch on unmount and ignores stale responses after taskId/serverId switch', async () => {
    const first = deferred<TaskPairBriefResponse>();
    const second = deferred<TaskPairBriefResponse>();
    let firstSignal: AbortSignal | undefined;
    fetchServerTaskPairBriefMock.mockImplementationOnce((_srv, _task, opts) => {
      firstSignal = opts?.signal;
      return first.promise;
    });
    fetchServerTaskPairBriefMock.mockImplementationOnce(() => second.promise);

    const view = render(<TaskPairBrief taskId="tsk_stale_1" serverId="srv-1" />);
    fireEvent.click(view.container.querySelector<HTMLButtonElement>('.task-pair-brief-checklist-toggle')!);
    expect(firstSignal?.aborted).toBe(false);

    view.rerender(<TaskPairBrief taskId="tsk_stale_2" serverId="srv-2" />);
    expect(firstSignal?.aborted).toBe(true);

    first.resolve({ ok: true, taskId: 'tsk_stale_1', brief: '- [x][x] Stale Item' });
    await Promise.resolve();
    expect(view.container.textContent).not.toContain('Stale Item');

    fireEvent.click(view.container.querySelector<HTMLButtonElement>('.task-pair-brief-checklist-toggle')!);
    second.resolve({ ok: true, taskId: 'tsk_stale_2', brief: '- [x][ ] Fresh Item' });
    await waitFor(() => expect(view.container.textContent).toContain('Fresh Item'));
  });

  it('falls back to fetchServerTaskPairBrief when WS brief lookup fails, and retries HTTP failure on reopen', async () => {
    const wsRequest = vi.fn();
    setTaskPairBriefRequester(wsRequest);
    fetchServerTaskPairBriefMock
      .mockResolvedValueOnce({ ok: false, error: 'rpc_timeout' })
      .mockResolvedValueOnce({ ok: true, taskId: 'tsk_ws_fallback', brief: 'Recovered\n- [x][x] Item', briefRevision: 'rev-fb' });

    const view = render(<TaskPairBrief taskId="tsk_ws_fallback" briefRevision="rev-fb" serverId="srv-1" />);
    const toggle = within(view.container).getByRole('button', { name: /^taskPair\.checklist_toggle/ });
    fireEvent.click(toggle);
    expect(wsRequest).toHaveBeenCalledWith('tsk_ws_fallback');

    receiveTaskPairBrief('tsk_ws_fallback', null, null);
    await waitFor(() => expect(fetchServerTaskPairBriefMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(view.container.textContent).toContain('taskPair.brief_unavailable'));

    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(wsRequest).toHaveBeenCalledTimes(2);
    receiveTaskPairBrief('tsk_ws_fallback', null, null);
    await waitFor(() => expect(fetchServerTaskPairBriefMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(view.container.textContent).toContain('1. Item'));
  });

  it('retries HTTP brief load directly on reopen when briefRevision is absent', async () => {
    fetchServerTaskPairBriefMock
      .mockResolvedValueOnce({ ok: false, error: 'rpc_timeout' })
      .mockResolvedValueOnce({ ok: true, taskId: 'tsk_http_retry', brief: 'HTTP Recovered\n- [x][ ] Only item' });

    const view = render(<TaskPairBrief taskId="tsk_http_retry" serverId="srv-1" />);
    const toggle = within(view.container).getByRole('button', { name: /^taskPair\.checklist_toggle/ });
    fireEvent.click(toggle);
    await waitFor(() => expect(fetchServerTaskPairBriefMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(view.container.textContent).toContain('taskPair.brief_unavailable'));

    fireEvent.click(toggle);
    fireEvent.click(toggle);
    await waitFor(() => expect(fetchServerTaskPairBriefMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(view.container.textContent).toContain('1. Only item'));
  });

  it('keeps returning null when brief, briefRevision, and serverId are all absent', () => {
    const view = render(<TaskPairBrief taskId="tsk_empty" />);
    expect(view.container.firstElementChild).toBeNull();
  });
});
