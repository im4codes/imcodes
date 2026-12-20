/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import type { SessionInfo } from '../../src/types.js';

const apiFetchMock = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

vi.mock('../../src/api.js', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

vi.mock('../../src/components/FloatingPanel.js', () => ({
  FloatingPanel: ({ title, children, onClose }: { title: string; children: unknown; onClose: () => void }) => (
    <div data-testid="floating-panel">
      <div>{title}</div>
      <button type="button" onClick={onClose}>close-panel</button>
      {children}
    </div>
  ),
}));

vi.mock('../../src/components/ChatMarkdown.js', () => ({
  ChatMarkdown: ({ content }: { content: string }) => <div>{content}</div>,
}));

vi.mock('../../src/hooks/useResourceEvent.js', () => ({
  useResourceEvent: vi.fn(),
}));

import { CronManager } from '../../src/pages/CronManager.js';

function makeJob(overrides: Partial<{
  id: string;
  server_id: string;
  project_name: string;
  name: string;
  cron_expr: string;
  target_role: string;
  target_session_name: string | null;
  action: string;
  status: string;
}> = {}) {
  return {
    id: overrides.id ?? 'job-1',
    server_id: overrides.server_id ?? 'srv-1',
    user_id: 'owner-1',
    name: overrides.name ?? 'Job 1',
    cron_expr: overrides.cron_expr ?? '*/15 * * * *',
    project_name: overrides.project_name ?? 'proj_a',
    target_role: overrides.target_role ?? 'brain',
    target_session_name: overrides.target_session_name ?? null,
    action: overrides.action ?? JSON.stringify({ type: 'command', command: 'echo hi' }),
    status: overrides.status ?? 'active',
    last_run_at: null,
    next_run_at: null,
    expires_at: null,
    completion_policy: 'recurring',
    created_at: 1_700_000_000_000,
  };
}

const sessions: SessionInfo[] = [
  { name: 'deck_proj_a_brain', project: 'proj_a', role: 'brain', agentType: 'claude-code-sdk', state: 'idle' },
  { name: 'deck_proj_b_brain', project: 'proj_b', role: 'brain', agentType: 'codex-sdk', state: 'idle' },
];

const subSessions = [
  { sessionName: 'deck_sub_a1', type: 'claude-code-sdk', state: 'idle', label: 'Sub A1', parentSession: 'deck_proj_a_brain' },
  { sessionName: 'deck_sub_b1', type: 'codex-sdk', state: 'idle', label: 'Sub B1', parentSession: 'deck_proj_b_brain' },
];

describe('CronManager shared scope permissions', () => {
  let confirmSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    confirmSpy = vi.spyOn(window, 'confirm');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it('allows whole-server share participants to manage jobs across all projects under the shared server and scopes CronForm sessions to editingJob.project_name', async () => {
    const jobs = [
      makeJob({ id: 'job-a', server_id: 'srv-1', project_name: 'proj_a', name: 'Job Proj A', status: 'active' }),
      makeJob({ id: 'job-b', server_id: 'srv-1', project_name: 'proj_b', name: 'Job Proj B', status: 'paused', target_session_name: 'deck_sub_b1' }),
    ];

    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/cron?')) return { jobs };
      if (url.includes('/status') || url.includes('/trigger') || url.startsWith('/api/cron/')) return { ok: true };
      return {};
    });

    const { container } = render(
      <CronManager
        serverId="srv-1"
        projectName="proj_a"
        sessions={sessions}
        subSessions={subSessions}
        servers={[{ id: 'srv-1', name: 'Shared Box' }]}
        sharedScope={true}
        readOnly={false}
        onBack={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Job Proj A')).toBeDefined();
      expect(screen.getByText('Job Proj B')).toBeDefined();
    });

    expect(apiFetchMock).toHaveBeenCalledWith('/api/cron?serverId=srv-1');
    expect(screen.queryByText('cron.read_only')).toBeNull();
    expect(screen.queryByText('cron.read_only_scope')).toBeNull();

    // Project badges appear on cards in wholeServerSharedScope
    expect(screen.getByText('proj_a')).toBeDefined();
    expect(screen.getByText('proj_b')).toBeDefined();

    // All action buttons on Job Proj B (another project on the same shared server) are enabled
    const jobBCard = screen.getByText('Job Proj B').closest('article')!;
    const resumeBtn = within(jobBCard).getByRole('button', { name: 'cron.resume' }) as HTMLButtonElement;
    const triggerBtn = within(jobBCard).getByRole('button', { name: 'cron.run_now' }) as HTMLButtonElement;
    const editBtn = within(jobBCard).getByRole('button', { name: 'cron.edit' }) as HTMLButtonElement;
    const deleteBtn = within(jobBCard).getByRole('button', { name: 'cron.delete_task' }) as HTMLButtonElement;

    expect(resumeBtn.disabled).toBe(false);
    expect(triggerBtn.disabled).toBe(false);
    expect(editBtn.disabled).toBe(false);
    expect(deleteBtn.disabled).toBe(false);

    fireEvent.click(resumeBtn);
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith('/api/cron/job-b/status', expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ status: 'active' }),
      }));
    });

    const callsBeforeTrigger = apiFetchMock.mock.calls.length;
    fireEvent.click(triggerBtn);
    expect(apiFetchMock).toHaveBeenCalledTimes(callsBeforeTrigger);
    expect(triggerBtn.getAttribute('data-armed')).toBe('true');
    fireEvent.click(triggerBtn);
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith('/api/cron/job-b/trigger', expect.objectContaining({
        method: 'POST',
      }));
    });

    // Editing Job Proj B opens CronForm with proj_b's sessions/sub-sessions (not proj_a's)
    fireEvent.click(editBtn);
    const panel = await screen.findByTestId('floating-panel');
    const subB1Option = panel.querySelector('option[value="sub:deck_sub_b1"]');
    expect(subB1Option).not.toBeNull();
    expect(subB1Option?.textContent).toContain('Sub B1');
    expect(panel.querySelector('option[value="sub:deck_sub_a1"]')).toBeNull();
    expect(panel.textContent).not.toContain('deck_proj_a_brain');

    fireEvent.click(within(panel).getByRole('button', { name: 'close-panel' }));

    const callsBeforeDelete = apiFetchMock.mock.calls.length;
    fireEvent.click(deleteBtn);
    expect(apiFetchMock).toHaveBeenCalledTimes(callsBeforeDelete);
    expect(deleteBtn.getAttribute('data-armed')).toBe('true');
    fireEvent.click(deleteBtn);
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith('/api/cron/job-b', expect.objectContaining({
        method: 'DELETE',
      }));
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(container.querySelector('button[title="cron.create"]')).not.toBeNull();
  });

  it('keeps viewer readOnly jobs and cross-server jobs read-only while letting owner edit same-server other-project jobs', async () => {
    const jobs = [
      makeJob({ id: 'job-same-other-proj', server_id: 'srv-1', project_name: 'proj_b', name: 'Same Server Other Proj', status: 'active' }),
      makeJob({ id: 'job-cross-server', server_id: 'srv-2', project_name: 'proj_remote', name: 'Cross Server Job', status: 'active' }),
    ];
    apiFetchMock.mockResolvedValue({ jobs });

    // 1) Viewer (readOnly=true) on wholeServerSharedScope -> everything disabled and no create button
    const viewerRender = render(
      <CronManager
        serverId="srv-1"
        projectName="proj_a"
        sessions={sessions}
        subSessions={subSessions}
        servers={[{ id: 'srv-1', name: 'Shared Box' }]}
        sharedScope={true}
        readOnly={true}
        onBack={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Same Server Other Proj')).toBeDefined();
    });
    expect(viewerRender.container.querySelector('button[title="cron.create"]')).toBeNull();
    const viewerCard = screen.getByText('Same Server Other Proj').closest('article')!;
    expect((within(viewerCard).getByRole('button', { name: 'cron.pause' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(viewerCard).getByRole('button', { name: 'cron.run_now' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(viewerCard).getByRole('button', { name: 'cron.edit' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(viewerCard).getByRole('button', { name: 'cron.delete_task' }) as HTMLButtonElement).disabled).toBe(true);

    viewerRender.unmount();

    // 2) Server owner with showAllServers -> same-server other project editable, cross-server read-only
    render(
      <CronManager
        serverId="srv-1"
        projectName="proj_a"
        sessions={sessions}
        subSessions={subSessions}
        servers={[{ id: 'srv-1', name: 'Main Box' }, { id: 'srv-2', name: 'Remote Box' }]}
        sharedScope={false}
        readOnly={false}
        onBack={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('checkbox'));

    await waitFor(() => {
      expect(screen.getByText('Same Server Other Proj')).toBeDefined();
      expect(screen.getByText('Cross Server Job')).toBeDefined();
    });

    const sameServerCard = screen.getByText('Same Server Other Proj').closest('article')!;
    expect((within(sameServerCard).getByRole('button', { name: 'cron.pause' }) as HTMLButtonElement).disabled).toBe(false);
    expect((within(sameServerCard).getByRole('button', { name: 'cron.edit' }) as HTMLButtonElement).disabled).toBe(false);

    const crossServerCard = screen.getByText('Cross Server Job').closest('article')!;
    expect(within(crossServerCard).getByText('cron.read_only')).toBeDefined();
    expect((within(crossServerCard).getByRole('button', { name: 'cron.pause' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(crossServerCard).getByRole('button', { name: 'cron.run_now' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(crossServerCard).getByRole('button', { name: 'cron.edit' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(crossServerCard).getByRole('button', { name: 'cron.delete_task' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('supports preCheck script + asyncCallback form create/edit/clear, hides for sharedSessionName, and renders skipped_ok execution status', async () => {
    const jobWithPreCheck = makeJob({
      id: 'job-precheck',
      name: 'Precheck Monitor',
      action: JSON.stringify({
        type: 'command',
        command: 'Investigate {{logFile}}',
        onlyWhenIdle: true,
        preCheck: {
          script: './scripts/check.sh',
          cwd: '/srv/app',
          timeoutMs: 120_000,
          asyncCallback: true,
          callbackTimeoutMs: 3_600_000,
          triggerOn: {
            nonZeroExit: true,
            timeout: true,
            nonEmptyOutput: false,
            exitCodes: [2, 3],
            outputContains: ['ERROR', 'FATAL'],
            outputRegex: 'panic|OOM',
          },
        },
      }),
    });
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/executions')) {
        return {
          executions: [
            {
              id: 'exec-ok-1',
              job_id: 'job-precheck',
              status: 'skipped_ok',
              receipt_state: 'confirmed',
              detail: 'Check OK (exit=0, 14ms); alert suppressed',
              created_at: 1_700_000_010_000,
            },
          ],
        };
      }
      if (url.includes('/api/cron/job-precheck')) {
        return { ok: true };
      }
      return { jobs: [jobWithPreCheck] };
    });

    const ownerRender = render(
      <CronManager
        serverId="srv-1"
        projectName="proj_a"
        sessions={sessions}
        subSessions={subSessions}
        onBack={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Precheck Monitor')).toBeDefined();
    });

    const card = screen.getByText('Precheck Monitor').closest('article')!;
    fireEvent.click(within(card).getByRole('button', { name: 'cron.history' }));
    await waitFor(() => {
      expect(screen.getByText('cron.status_skipped_ok')).toBeDefined();
    });

    fireEvent.click(within(card).getByRole('button', { name: 'cron.edit' }));
    expect((screen.getByDisplayValue('./scripts/check.sh') as HTMLTextAreaElement).value).toBe('./scripts/check.sh');
    expect((screen.getByDisplayValue('120') as HTMLInputElement).value).toBe('120');
    expect((screen.getByDisplayValue('3600') as HTMLInputElement).value).toBe('3600');
    expect(screen.getByText('cron.precheck_timeout_sec')).toBeDefined();
    expect(screen.getByText('cron.precheck_callback_timeout_sec')).toBeDefined();
    expect(screen.getByText('cron.precheck_async_callback_help')).toBeDefined();

    // Editing in seconds converts back to milliseconds in API payload
    fireEvent.input(screen.getByDisplayValue('120'), { target: { value: '90' } });
    fireEvent.input(screen.getByDisplayValue('3600'), { target: { value: '1800' } });
    fireEvent.click(screen.getByRole('button', { name: 'cron.save' }));

    await waitFor(() => {
      const putCall = apiFetchMock.mock.calls.find(([, init]) => (init as { method?: string } | undefined)?.method === 'PUT');
      expect(putCall).toBeDefined();
      const body = JSON.parse(String((putCall![1] as { body: string }).body)) as {
        action: { preCheck?: { timeoutMs?: number; callbackTimeoutMs?: number } };
      };
      expect(body.action.preCheck?.timeoutMs).toBe(90_000);
      expect(body.action.preCheck?.callbackTimeoutMs).toBe(1_800_000);
    });

    // Re-open edit and toggle off clears preCheck when saving
    apiFetchMock.mockClear();
    fireEvent.click(within(card).getByRole('button', { name: 'cron.edit' }));
    const preCheckToggle = screen.getByLabelText(/cron\.precheck_enable/) as HTMLInputElement;
    expect(preCheckToggle.checked).toBe(true);
    fireEvent.click(preCheckToggle);
    expect(preCheckToggle.checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'cron.save' }));

    await waitFor(() => {
      const putCall = apiFetchMock.mock.calls.find(([, init]) => (init as { method?: string } | undefined)?.method === 'PUT');
      expect(putCall).toBeDefined();
      const body = JSON.parse(String((putCall![1] as { body: string }).body)) as { action: { preCheck?: unknown } };
      expect(body.action.preCheck).toBeUndefined();
    });
    ownerRender.unmount();

    // Shared session form must hide preCheck UI
    apiFetchMock.mockResolvedValue({ jobs: [] });
    const sharedRender = render(
      <CronManager
        serverId="srv-1"
        projectName="proj_a"
        sessions={sessions}
        subSessions={subSessions}
        sharedSessionName="deck_proj_a_brain"
        onBack={() => {}}
      />,
    );
    await waitFor(() => {
      expect(sharedRender.container.querySelector('button[title="cron.create"]')).not.toBeNull();
    });
    fireEvent.click(sharedRender.container.querySelector('button[title="cron.create"]')!);
    expect(screen.queryByText('cron.precheck_enable')).toBeNull();
  });

  it('shows default preCheck timeouts in seconds (60 / 7200) and preserves fractional ms values (1500ms -> 1.5s -> 1500ms)', async () => {
    const jobWithFractional = makeJob({
      id: 'job-precheck-frac',
      name: 'Fractional Precheck',
      action: JSON.stringify({
        type: 'command',
        command: 'echo hi',
        onlyWhenIdle: true,
        preCheck: {
          script: './scripts/fast.sh',
          timeoutMs: 1_500,
          asyncCallback: true,
          callbackTimeoutMs: 60_500,
          triggerOn: { nonZeroExit: true, timeout: true, nonEmptyOutput: false },
        },
      }),
    });
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/api/cron/job-precheck-frac')) return { ok: true };
      return { jobs: [jobWithFractional] };
    });

    const view = render(
      <CronManager
        serverId="srv-1"
        projectName="proj_a"
        sessions={sessions}
        subSessions={subSessions}
        onBack={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Fractional Precheck')).toBeDefined();
    });

    // Check defaults on new task form
    fireEvent.click(view.container.querySelector('button[title="cron.create"]')!);
    fireEvent.click(screen.getByLabelText(/cron\.precheck_enable/));
    const defaultTimeoutInput = screen.getByDisplayValue('60') as HTMLInputElement;
    expect(defaultTimeoutInput.min).toBe('1');
    expect(defaultTimeoutInput.max).toBe('900');
    expect(defaultTimeoutInput.step).toBe('any');
    fireEvent.click(screen.getByLabelText(/cron\.precheck_async_callback/));
    const defaultCbInput = screen.getByDisplayValue('7200') as HTMLInputElement;
    expect(defaultCbInput.min).toBe('60');
    expect(defaultCbInput.max).toBe('86400');
    expect(defaultCbInput.step).toBe('any');
    fireEvent.click(screen.getByRole('button', { name: 'cron.cancel' }));

    // Edit fractional job and verify roundtrip 1500ms -> 1.5s -> 1500ms
    const card = screen.getByText('Fractional Precheck').closest('article')!;
    fireEvent.click(within(card).getByRole('button', { name: 'cron.edit' }));
    expect((screen.getByDisplayValue('1.5') as HTMLInputElement).value).toBe('1.5');
    expect((screen.getByDisplayValue('60.5') as HTMLInputElement).value).toBe('60.5');
    fireEvent.click(screen.getByRole('button', { name: 'cron.save' }));

    await waitFor(() => {
      const putCall = apiFetchMock.mock.calls.find(([, init]) => (init as { method?: string } | undefined)?.method === 'PUT');
      expect(putCall).toBeDefined();
      const body = JSON.parse(String((putCall![1] as { body: string }).body)) as {
        action: { preCheck?: { timeoutMs?: number; callbackTimeoutMs?: number } };
      };
      expect(body.action.preCheck?.timeoutMs).toBe(1_500);
      expect(body.action.preCheck?.callbackTimeoutMs).toBe(60_500);
    });

    // Empty timeout input submits undefined (falls back to server default, not 0 or NaN)
    apiFetchMock.mockClear();
    fireEvent.click(within(card).getByRole('button', { name: 'cron.edit' }));
    fireEvent.input(screen.getByDisplayValue('1.5'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'cron.save' }));
    await waitFor(() => {
      const putCall = apiFetchMock.mock.calls.find(([, init]) => (init as { method?: string } | undefined)?.method === 'PUT');
      expect(putCall).toBeDefined();
      const body = JSON.parse(String((putCall![1] as { body: string }).body)) as {
        action: { preCheck?: { timeoutMs?: number; callbackTimeoutMs?: number } };
      };
      expect(body.action.preCheck?.timeoutMs).toBeUndefined();
      expect(body.action.preCheck?.callbackTimeoutMs).toBe(60_500);
    });

    view.unmount();
  });
});
