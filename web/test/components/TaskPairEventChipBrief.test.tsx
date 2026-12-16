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

import { TASK_PAIR_TIMELINE_EVENT } from '@shared/task-pair.js';
import { TaskPairEventChip } from '../../src/components/TaskPairEventChip.js';
import { TaskPairBrief } from '../../src/components/TaskPairBrief.js';
import { TaskPairStatusPanel } from '../../src/components/TaskPairStatusPanel.js';
import {
  TASK_PAIR_BRIEF_REQUEST_TIMEOUT_MS,
  receiveTaskPairBrief,
  requestTaskPairBrief,
  resetTaskPairBriefStoreForTests,
  setTaskPairBriefRequester,
  taskPairBriefStatus,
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
    vi.useRealTimers();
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

  it('shows localized empty-brief notice instead of blank panel for empty, whitespace, and checklist-only responses, and retries empty HTTP results on reopen', async () => {
    fetchServerTaskPairBriefMock
      .mockResolvedValueOnce({ ok: true, taskId: 'tsk_empty_ok', brief: '', briefRevision: 'rev-empty-ignored', checklist: { total: 0, implemented: 0, audited: 0 } })
      .mockResolvedValueOnce({ ok: true, taskId: 'tsk_empty_ok', brief: '   \n\t ', checklist: { total: 0, implemented: 0, audited: 0 } })
      .mockResolvedValueOnce({ ok: true, taskId: 'tsk_empty_ok', brief: '- [x][ ] Checklist only item' });

    const view = render(<TaskPairBrief taskId="tsk_empty_ok" serverId="srv-1" />);
    const briefBtn = view.container.querySelector<HTMLButtonElement>('.task-pair-brief-toggle')!;
    const checkBtn = view.container.querySelector<HTMLButtonElement>('.task-pair-brief-checklist-toggle')!;

    // 1) Empty ok:true, brief:"" -> non-blank localized status, not cached in brief store
    fireEvent.click(briefBtn);
    const contentRegion = () => view.container.querySelector<HTMLElement>('.task-pair-brief-content:not(.task-pair-brief-checklist-panel)')!;
    await waitFor(() => expect(contentRegion().getAttribute('aria-busy')).toBe('false'));
    expect(contentRegion().textContent?.trim()).toBe('taskMode.brief_empty');
    expect(taskPairBriefStatus('rev-empty-ignored')).toBe('idle');

    // Checklist panel still works independently
    fireEvent.click(checkBtn);
    expect(view.container.querySelector('.task-pair-brief-checklist-panel')?.textContent).toContain('taskPair.checklist_empty');

    // Collapse both and reopen -> retries HTTP, gets whitespace brief -> still shows localized notice
    fireEvent.click(checkBtn);
    fireEvent.click(briefBtn);
    fireEvent.click(briefBtn);
    await waitFor(() => expect(fetchServerTaskPairBriefMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(contentRegion().getAttribute('aria-busy')).toBe('false'));
    expect(contentRegion().textContent?.trim()).toBe('taskMode.brief_empty');

    // Collapse and reopen -> gets checklist-only brief -> brief shows localized empty-body notice, checklist shows item independently
    fireEvent.click(briefBtn);
    fireEvent.click(briefBtn);
    await waitFor(() => expect(fetchServerTaskPairBriefMock).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(contentRegion().textContent?.trim()).toBe('taskMode.brief_empty'));
    fireEvent.click(checkBtn);
    expect(view.container.querySelectorAll('.task-pair-brief-checklist-row')).toHaveLength(1);
    expect(checkBtn.querySelector('.task-pair-brief-checklist-summary')?.textContent).toBe('1/1 : 0/1');
  });

  it('does not hang an older mounted revision view when a newer revision of the same task is requested concurrently', async () => {
    const wsRequest = vi.fn();
    setTaskPairBriefRequester(wsRequest);
    fetchServerTaskPairBriefMock.mockResolvedValueOnce({
      ok: true,
      taskId: 'tsk_concurrent',
      brief: 'Latest HTTP body\n- [x][x] Done',
      briefRevision: 'rev-new',
    });

    const oldView = render(<TaskPairBrief taskId="tsk_concurrent" briefRevision="rev-old" serverId="srv-1" />);
    const newView = render(<TaskPairBrief taskId="tsk_concurrent" briefRevision="rev-new" serverId="srv-1" />);

    fireEvent.click(oldView.container.querySelector<HTMLButtonElement>('.task-pair-brief-toggle')!);
    fireEvent.click(newView.container.querySelector<HTMLButtonElement>('.task-pair-brief-toggle')!);
    expect(wsRequest).toHaveBeenCalledTimes(2);
    expect(taskPairBriefStatus('rev-old')).toBe('loading');
    expect(taskPairBriefStatus('rev-new')).toBe('loading');

    // Daemon replies only with current rev-new for both requests
    receiveTaskPairBrief('tsk_concurrent', 'rev-new', 'Latest WS body\n- [x][x] Done');
    receiveTaskPairBrief('tsk_concurrent', 'rev-new', 'Latest WS body\n- [x][x] Done');

    await waitFor(() => expect(newView.container.querySelector('[data-testid="mock-markdown"]')?.textContent).toBe('Latest WS body'));
    expect(taskPairBriefStatus('rev-old')).toBe('failed');
    await waitFor(() => expect(fetchServerTaskPairBriefMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(oldView.container.querySelector('[data-testid="mock-markdown"]')?.textContent).toBe('Latest HTTP body'));
  });

  it('keeps independent timeout timers per (taskId, revision) so concurrent requests cannot strand an older request', () => {
    vi.useFakeTimers();
    const wsRequest = vi.fn();
    setTaskPairBriefRequester(wsRequest);

    requestTaskPairBrief('tsk_timer', 'rev-1');
    requestTaskPairBrief('tsk_timer', 'rev-2');
    expect(taskPairBriefStatus('rev-1')).toBe('loading');
    expect(taskPairBriefStatus('rev-2')).toBe('loading');

    vi.advanceTimersByTime(TASK_PAIR_BRIEF_REQUEST_TIMEOUT_MS + 10);
    expect(taskPairBriefStatus('rev-1')).toBe('failed');
    expect(taskPairBriefStatus('rev-2')).toBe('failed');
  });

  it('invalidates cached HTTP brief on legacy no-revision rows when counts change (closed/open/late-response) and skips redundant refetches when unchanged', async () => {
    const slowOld = deferred<TaskPairBriefResponse>();
    fetchServerTaskPairBriefMock
      .mockResolvedValueOnce({ ok: true, taskId: 'tsk_legacy', brief: '- [ ][ ] Step 1' })
      .mockResolvedValueOnce({ ok: true, taskId: 'tsk_legacy', brief: '- [x][ ] Step 1' })
      .mockReturnValueOnce(slowOld.promise)
      .mockResolvedValueOnce({ ok: true, taskId: 'tsk_legacy', brief: '- [x][x] Step 1' });

    const view = render(
      <TaskPairBrief
        taskId="tsk_legacy"
        serverId="srv-1"
        checklist={{ total: 1, implemented: 0, audited: 0 }}
      />,
    );
    const checkBtn = () => view.container.querySelector<HTMLButtonElement>('.task-pair-brief-checklist-toggle')!;

    // 1) Open -> fetches 0/1; same counts rerender reuses cache (no duplicate fetch)
    fireEvent.click(checkBtn());
    await waitFor(() => expect(fetchServerTaskPairBriefMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(view.container.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false));

    view.rerender(<TaskPairBrief taskId="tsk_legacy" serverId="srv-1" checklist={{ total: 1, implemented: 0, audited: 0 }} />);
    expect(fetchServerTaskPairBriefMock).toHaveBeenCalledTimes(1);

    // 2) Close -> checklist progresses 0/1 -> 1/1 -> summary updates without eager fetch, reopen fetches fresh brief
    fireEvent.click(checkBtn());
    view.rerender(<TaskPairBrief taskId="tsk_legacy" serverId="srv-1" checklist={{ total: 1, implemented: 1, audited: 0 }} />);
    expect(checkBtn().querySelector('.task-pair-brief-checklist-summary')?.textContent).toBe('1/1 : 0/1');
    expect(fetchServerTaskPairBriefMock).toHaveBeenCalledTimes(1);

    fireEvent.click(checkBtn());
    await waitFor(() => expect(fetchServerTaskPairBriefMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(view.container.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true));

    // 3) Staying open with sourceVersion bump starts slow request #3, then counts advance to 1/1:1/1 -> fires request #4 and ignores late #3
    view.rerender(<TaskPairBrief taskId="tsk_legacy" serverId="srv-1" checklist={{ total: 1, implemented: 1, audited: 0 }} sourceVersion="v2" />);
    await waitFor(() => expect(fetchServerTaskPairBriefMock).toHaveBeenCalledTimes(3));

    view.rerender(<TaskPairBrief taskId="tsk_legacy" serverId="srv-1" checklist={{ total: 1, implemented: 1, audited: 1 }} sourceVersion="v3" />);
    await waitFor(() => expect(fetchServerTaskPairBriefMock).toHaveBeenCalledTimes(4));
    await waitFor(() => {
      const boxes = [...view.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
      expect(boxes).toHaveLength(2);
      expect(boxes.every((box) => box.checked)).toBe(true);
    });

    // Late resolution from superseded request #3 must not revert audited checkbox back to false
    slowOld.resolve({ ok: true, taskId: 'tsk_legacy', brief: '- [x][ ] Step 1' });
    await Promise.resolve();
    const boxesAfter = [...view.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(boxesAfter.every((box) => box.checked)).toBe(true);
  });

  it('redacts internal tsk_ IDs across inline, WS, HTTP brief prose, checklist rows, and expanded payload details while preserving raw hashing/fetching', async () => {
    // Inline + payloadJson redaction in TaskPairEventChip
    const inlineChip = render(
      <TaskPairEventChip
        eventId="evt-redact-inline"
        serverId="srv-1"
        payload={{
          taskId: 'tsk_9000000001',
          title: 'Safe visible title',
          writer: 'daemon',
          verb: 'WORKING',
          toStatus: 'working',
          brief: 'Continue tsk_1234567890 after Pair tsk_7777777777\n- [x][ ] Review tsk_1234567890',
        }}
      />,
    );
    fireEvent.click(inlineChip.container.querySelector<HTMLButtonElement>('.task-pair-card-toggle')!);
    fireEvent.click(inlineChip.container.querySelector<HTMLButtonElement>('.task-pair-brief-toggle')!);
    fireEvent.click(inlineChip.container.querySelector<HTMLButtonElement>('.task-pair-brief-checklist-toggle')!);

    expect(inlineChip.container.querySelector('[data-testid="mock-markdown"]')?.textContent).toBe('Continue [task] after Pair');
    expect(inlineChip.container.querySelector('.task-pair-brief-checklist-row')?.textContent).toBe('1. Review [task]');
    expect(inlineChip.container.querySelector('.task-pair-brief-checklist-summary')?.textContent).toBe('1/1 : 0/1');
    const payloadPre = inlineChip.container.querySelector('.task-pair-card-payload pre')?.textContent ?? '';
    expect(payloadPre).not.toContain('tsk_1234567890');
    expect(payloadPre).not.toContain('tsk_7777777777');

    // WS brief redaction
    const wsRequest = vi.fn();
    setTaskPairBriefRequester(wsRequest);
    const wsView = render(<TaskPairBrief taskId="tsk_real_ws" briefRevision="rev-redact-ws" serverId="srv-1" />);
    fireEvent.click(wsView.container.querySelector<HTMLButtonElement>('.task-pair-brief-toggle')!);
    fireEvent.click(wsView.container.querySelector<HTMLButtonElement>('.task-pair-brief-checklist-toggle')!);
    receiveTaskPairBrief('tsk_real_ws', 'rev-redact-ws', 'See tsk_4444444444\n- [ ][ ] Check tsk_5555555555');
    await waitFor(() => expect(wsView.container.querySelector('[data-testid="mock-markdown"]')?.textContent).toBe('See [task]'));
    expect(wsView.container.querySelector('.task-pair-brief-checklist-row')?.textContent).toBe('1. Check [task]');
    expect(wsRequest).toHaveBeenCalledWith('tsk_real_ws');

    // HTTP brief redaction
    fetchServerTaskPairBriefMock.mockResolvedValueOnce({
      ok: true,
      taskId: 'tsk_real_http',
      brief: 'HTTP body Pair tsk_6666666666\n- [x][x] Verify tsk_8888888888',
    });
    const httpView = render(<TaskPairBrief taskId="tsk_real_http" serverId="srv-1" />);
    fireEvent.click(httpView.container.querySelector<HTMLButtonElement>('.task-pair-brief-toggle')!);
    fireEvent.click(httpView.container.querySelector<HTMLButtonElement>('.task-pair-brief-checklist-toggle')!);
    await waitFor(() => expect(httpView.container.querySelector('[data-testid="mock-markdown"]')?.textContent).toBe('HTTP body Pair'));
    expect(httpView.container.querySelector('.task-pair-brief-checklist-row')?.textContent).toBe('1. Verify [task]');
    expect(fetchServerTaskPairBriefMock).toHaveBeenCalledWith('srv-1', 'tsk_real_http', expect.anything());
  });

  it('redacts internal tsk_ IDs when title is absent or unusable and falls back to deriving title from brief in both TaskPairEventChip and TaskPairStatusPanel', () => {
    const payload = {
      taskId: 'tsk_fallback_self',
      title: 'tsk_fallback_self',
      writer: 'daemon',
      verb: 'WORKING',
      toStatus: 'working',
      brief: 'Continue tsk_1234567890\n- [ ][ ] Check tsk_5555555555',
    };

    const chip = render(<TaskPairEventChip eventId="evt-derived-title" serverId="srv-1" payload={payload} />);
    expect(chip.container.querySelector('.task-pair-title-preview-trigger')?.textContent).toBe('Continue [task]');
    const chipToggle = chip.container.querySelector<HTMLButtonElement>('.task-pair-card-toggle')!;
    expect(chipToggle.getAttribute('aria-description')).not.toContain('tsk_1234567890');
    fireEvent.click(chipToggle);
    const payloadPre = chip.container.querySelector('.task-pair-card-payload pre')?.textContent ?? '';
    expect(payloadPre).not.toContain('tsk_1234567890');
    expect(payloadPre).not.toContain('tsk_5555555555');

    const panel = render(
      <TaskPairStatusPanel
        serverId="srv-1"
        visible
        events={[
          {
            eventId: 'evt-derived-title',
            sessionId: 'deck_proj_brain',
            type: TASK_PAIR_TIMELINE_EVENT,
            ts: 1700000001000,
            seq: 1,
            epoch: 0,
            source: 'daemon',
            confidence: 'high',
            payload,
          } as never,
        ]}
      />,
    );
    if (panel.container.querySelector('.task-pair-status-panel.is-collapsed')) {
      fireEvent.click(panel.container.querySelector<HTMLButtonElement>('.task-pair-status-toggle')!);
    }
    expect(panel.container.querySelector('.task-pair-status-row-title')?.textContent).toBe('Continue [task]');
  });

  it('deduplicates concurrent HTTP brief fetches across TaskPairEventChip and TaskPairStatusPanel for the same historical event, survives single-view unmount, and rejects stale generations on progress updates', async () => {
    const first = deferred<TaskPairBriefResponse>();
    const second = deferred<TaskPairBriefResponse>();
    let firstSignal: AbortSignal | undefined;
    fetchServerTaskPairBriefMock
      .mockImplementationOnce((_srv, _task, opts) => {
        firstSignal = opts?.signal;
        return first.promise;
      })
      .mockImplementationOnce(() => second.promise);

    const basePayload = {
      taskId: 'tsk_shared_hist',
      title: 'Shared historical task',
      writer: 'daemon',
      verb: 'WORKING',
      toStatus: 'working',
      checklist: { total: 1, implemented: 0, audited: 0 },
    };

    const chip = render(
      <TaskPairEventChip
        eventId="evt-hist-1"
        timestamp={1700000001000}
        serverId="srv-1"
        payload={basePayload}
      />,
    );
    const panel = render(
      <TaskPairStatusPanel
        serverId="srv-1"
        visible
        events={[
          {
            eventId: 'evt-hist-1',
            sessionId: 'deck_proj_brain',
            type: TASK_PAIR_TIMELINE_EVENT,
            ts: 1700000001000,
            seq: 1,
            epoch: 0,
            source: 'daemon',
            confidence: 'high',
            payload: basePayload,
          } as never,
        ]}
      />,
    );
    if (panel.container.querySelector('.task-pair-status-panel.is-collapsed')) {
      fireEvent.click(panel.container.querySelector<HTMLButtonElement>('.task-pair-status-toggle')!);
    }

    fireEvent.click(chip.container.querySelector<HTMLButtonElement>('.task-pair-card-toggle')!);
    fireEvent.click(chip.container.querySelector<HTMLButtonElement>('.task-pair-brief-toggle')!);
    fireEvent.click(panel.container.querySelector<HTMLButtonElement>('.task-pair-brief-toggle')!);

    // Even with distinct view sourceVersion formats, both views share 1 HTTP request
    expect(fetchServerTaskPairBriefMock).toHaveBeenCalledTimes(1);
    expect(firstSignal?.aborted).toBe(false);

    // Unmounting one view leaves the shared request un-aborted for the remaining view
    chip.unmount();
    expect(firstSignal?.aborted).toBe(false);

    // Advance checklist progress on the remaining open panel -> invalidates request #1 and starts request #2
    const nextPayload = {
      ...basePayload,
      verb: 'CHECK',
      checklist: { total: 1, implemented: 1, audited: 0 },
    };
    panel.rerender(
      <TaskPairStatusPanel
        serverId="srv-1"
        visible
        events={[
          {
            eventId: 'evt-hist-1',
            sessionId: 'deck_proj_brain',
            type: TASK_PAIR_TIMELINE_EVENT,
            ts: 1700000001000,
            seq: 1,
            epoch: 0,
            source: 'daemon',
            confidence: 'high',
            payload: basePayload,
          } as never,
          {
            eventId: 'evt-hist-2',
            sessionId: 'deck_proj_brain',
            type: TASK_PAIR_TIMELINE_EVENT,
            ts: 1700000002000,
            seq: 2,
            epoch: 0,
            source: 'daemon',
            confidence: 'high',
            payload: nextPayload,
          } as never,
        ]}
      />,
    );

    await waitFor(() => expect(fetchServerTaskPairBriefMock).toHaveBeenCalledTimes(2));

    // Late resolution of stale generation #1 must be rejected
    first.resolve({ ok: true, taskId: 'tsk_shared_hist', brief: 'Stale historical body\n- [ ][ ] Old step' });
    await Promise.resolve();
    expect(panel.container.textContent).not.toContain('Stale historical body');

    // Fresh generation #2 resolves and renders cleanly
    second.resolve({ ok: true, taskId: 'tsk_shared_hist', brief: 'Fresh updated body\n- [x][ ] Updated step' });
    await waitFor(() => expect(panel.container.querySelector('[data-testid="mock-markdown"]')?.textContent).toBe('Fresh updated body'));
  });

  it.each([
    {
      label: 'progress advance (0/1 -> 1/1)',
      taskId: 'tsk_cross_tick',
      oldChecklist: { total: 1, implemented: 0, audited: 0 },
      oldVerb: 'DISPATCH',
      oldStatus: 'working',
      oldBrief: '- [ ][ ] Earlier',
      newChecklist: { total: 1, implemented: 1, audited: 0 },
      newVerb: 'CHECK',
      newStatus: 'working',
      newBrief: '- [x][ ] Current',
      expectedOldSummary: '0/1 : 0/1',
      expectedNewSummary: '1/1 : 0/1',
      expectedNewRow: '1. Current',
      expectedNewChecked: true,
    },
    {
      label: 'checklist untick (1/1 -> 0/1)',
      taskId: 'tsk_cross_untick',
      oldChecklist: { total: 1, implemented: 1, audited: 0 },
      oldVerb: 'CHECK',
      oldStatus: 'working',
      oldBrief: '- [x][ ] Checked before rework',
      newChecklist: { total: 1, implemented: 0, audited: 0 },
      newVerb: 'CHECK',
      newStatus: 'rework',
      newBrief: '- [ ][ ] Unchecked after rework',
      expectedOldSummary: '1/1 : 0/1',
      expectedNewSummary: '0/1 : 0/1',
      expectedNewRow: '1. Unchecked after rework',
      expectedNewChecked: false,
    },
  ])('keeps a newly opened TaskPairStatusPanel isolated from a still-pending older TaskPairEventChip HTTP request ($label)', async (spec) => {
    const oldReq = deferred<TaskPairBriefResponse>();
    const newReq = deferred<TaskPairBriefResponse>();
    fetchServerTaskPairBriefMock
      .mockReturnValueOnce(oldReq.promise)
      .mockReturnValueOnce(newReq.promise);

    const chip = render(
      <TaskPairEventChip
        eventId="evt-old"
        timestamp={1}
        serverId="srv-1"
        payload={{
          taskId: spec.taskId,
          title: 'Cross view isolation',
          writer: 'daemon',
          verb: spec.oldVerb,
          toStatus: spec.oldStatus,
          round: 1,
          checklist: spec.oldChecklist,
        }}
      />,
    );
    fireEvent.click(chip.container.querySelector<HTMLButtonElement>('.task-pair-card-toggle')!);
    fireEvent.click(chip.container.querySelector<HTMLButtonElement>('.task-pair-brief-checklist-toggle')!);
    expect(fetchServerTaskPairBriefMock).toHaveBeenCalledTimes(1);

    const panel = render(
      <TaskPairStatusPanel
        serverId="srv-1"
        visible
        events={[
          {
            eventId: 'evt-new',
            sessionId: 'deck_proj_brain',
            type: TASK_PAIR_TIMELINE_EVENT,
            ts: 2,
            seq: 2,
            epoch: 0,
            source: 'daemon',
            confidence: 'high',
            payload: {
              taskId: spec.taskId,
              title: 'Cross view isolation',
              writer: 'daemon',
              verb: spec.newVerb,
              toStatus: spec.newStatus,
              round: 1,
              checklist: spec.newChecklist,
            },
          } as never,
        ]}
      />,
    );
    if (panel.container.querySelector('.task-pair-status-panel.is-collapsed')) {
      fireEvent.click(panel.container.querySelector<HTMLButtonElement>('.task-pair-status-toggle')!);
    }

    const panelCheckBtn = () => panel.container.querySelector<HTMLButtonElement>('.task-pair-brief-checklist-toggle')!;
    expect(panelCheckBtn().querySelector('.task-pair-brief-checklist-summary')?.textContent).toBe(spec.expectedNewSummary);
    fireEvent.click(panelCheckBtn());
    expect(fetchServerTaskPairBriefMock).toHaveBeenCalledTimes(2);

    // Newer panel response arrives first
    newReq.resolve({ ok: true, taskId: spec.taskId, brief: spec.newBrief });
    await waitFor(() => expect(panel.container.querySelector('.task-pair-brief-checklist-row')?.textContent).toBe(spec.expectedNewRow));
    expect(panelCheckBtn().querySelector('.task-pair-brief-checklist-summary')?.textContent).toBe(spec.expectedNewSummary);
    expect(panel.container.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(spec.expectedNewChecked);

    // Late resolution of older mounted chip's HTTP request updates only the chip and never overwrites the panel
    oldReq.resolve({ ok: true, taskId: spec.taskId, brief: spec.oldBrief });
    await waitFor(() => expect(chip.container.querySelector('.task-pair-brief-checklist-summary')?.textContent).toBe(spec.expectedOldSummary));
    expect(panelCheckBtn().querySelector('.task-pair-brief-checklist-summary')?.textContent).toBe(spec.expectedNewSummary);
    expect(panel.container.querySelector('.task-pair-brief-checklist-row')?.textContent).toBe(spec.expectedNewRow);
    expect(panel.container.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(spec.expectedNewChecked);
  });
});
