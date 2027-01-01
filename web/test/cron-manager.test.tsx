/**
 * @vitest-environment jsdom
 */
import { h } from 'preact';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/preact';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CronManager } from '../src/pages/CronManager.js';
import type { SessionInfo } from '../src/types.js';
import type { WsClient } from '../src/ws-client.js';
import { RESOURCE_EVENT_MSG, RESOURCE_TOPICS } from '@shared/resource-events.js';

const apiFetch = vi.fn();

vi.mock('../src/api.js', () => ({
  apiFetch: (...args: unknown[]) => apiFetch(...args),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../src/components/FloatingPanel.js', () => ({
  FloatingPanel: ({ children }: { children: any }) => <div>{children}</div>,
}));

const sessions: SessionInfo[] = [
  { name: 'deck_cd_brain', project: 'cd', role: 'brain', agentType: 'claude-code', state: 'idle' },
  { name: 'deck_other_brain', project: 'other', role: 'brain', agentType: 'claude-code', state: 'idle' },
];

const subSessions = [
  { sessionName: 'deck_sub_52123h2r', type: 'codex', label: 'dance', state: 'idle', parentSession: 'deck_cd_brain' },
  { sessionName: 'deck_sub_audit', type: 'claude-code-sdk', label: 'audit', state: 'idle', parentSession: 'deck_cd_brain' },
];

function cronJob(overrides: Partial<any> = {}) {
  return {
    id: 'job-1',
    server_id: 'srv-current',
    name: 'Current job',
    cron_expr: '0 9 * * *',
    project_name: 'cd',
    target_role: 'brain',
    target_session_name: null,
    action: JSON.stringify({ type: 'command', command: 'hello' }),
    status: 'active',
    last_run_at: null,
    next_run_at: Date.now() + 60_000,
    expires_at: null,
    created_at: Date.now(),
    ...overrides,
  };
}

function expectedDateTimeLocalValue(ts: number): string {
  const date = new Date(ts);
  const pad = (value: number) => String(value).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join('-') + `T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

describe('CronManager', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const store: Record<string, string> = {};
    Object.defineProperty(globalThis, 'localStorage', {
      value: {
        getItem: (k: string) => store[k] ?? null,
        setItem: (k: string, v: string) => { store[k] = v; },
        removeItem: (k: string) => { delete store[k]; },
        clear: () => { for (const k of Object.keys(store)) delete store[k]; },
        key: (i: number) => Object.keys(store)[i] ?? null,
        get length() { return Object.keys(store).length; },
      },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('renders other-server jobs as read-only', async () => {
    apiFetch.mockResolvedValueOnce({
      jobs: [{
        id: 'job-1',
        server_id: 'srv-other',
        name: 'Other server job',
        cron_expr: '0 9 * * *',
        project_name: 'cd',
        target_role: 'brain',
        target_session_name: null,
        action: JSON.stringify({ type: 'command', command: 'hello' }),
        status: 'active',
        last_run_at: null,
        next_run_at: null,
        expires_at: null,
        created_at: Date.now(),
      }],
    });

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        onBack={vi.fn()}
        servers={[{ id: 'srv-current', name: 'Current' }, { id: 'srv-other', name: 'Other' }]}
      />,
    );

    expect(await screen.findByText('Other server job')).toBeDefined();
    expect(screen.getByText('cron.read_only')).toBeDefined();
    expect(screen.getByText('cron.read_only_scope')).toBeDefined();

    const triggerBtn = screen.getByText('▶') as HTMLButtonElement;
    const editBtn = screen.getByText('✎') as HTMLButtonElement;
    const deleteBtn = screen.getByText('✕') as HTMLButtonElement;
    expect(triggerBtn.disabled).toBe(true);
    expect(editBtn.disabled).toBe(true);
    expect(deleteBtn.disabled).toBe(true);
  });

  it('scopes shared viewer requests to the covered session and hides mutations', async () => {
    apiFetch.mockResolvedValueOnce({ jobs: [cronJob()] });

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        activeSession="deck_cd_brain"
        sharedSessionName="deck_cd_brain"
        readOnly
        onBack={vi.fn()}
      />,
    );

    expect(await screen.findByText('Current job')).toBeDefined();
    expect(apiFetch).toHaveBeenCalledWith(expect.stringContaining('sessionName=deck_cd_brain'));
    expect(screen.queryByTitle('cron.create')).toBeNull();
    expect((screen.getByText('▶') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByText('✎') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByText('✕') as HTMLButtonElement).disabled).toBe(true);
  });

  it('scopes shared participant requests to the covered project and allows creating and editing project jobs', async () => {
    apiFetch.mockResolvedValueOnce({ jobs: [cronJob()] });

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        activeSession="deck_sub_1"
        sharedSessionName="deck_sub_1"
        readOnly={false}
        onBack={vi.fn()}
      />,
    );

    expect(await screen.findByText('Current job')).toBeDefined();
    expect(apiFetch).toHaveBeenCalledWith(expect.stringContaining('sessionName=deck_sub_1'));
    const createBtn = screen.getByTitle('cron.create') as HTMLButtonElement;
    expect(createBtn).toBeDefined();
    expect(createBtn.disabled).toBe(false);

    const triggerBtn = screen.getByText('▶') as HTMLButtonElement;
    const editBtn = screen.getByText('✎') as HTMLButtonElement;
    const deleteBtn = screen.getByText('✕') as HTMLButtonElement;
    expect(triggerBtn.disabled).toBe(false);
    expect(editBtn.disabled).toBe(false);
    expect(deleteBtn.disabled).toBe(false);
  });

  it('scopes a whole-server participant to the selected server and keeps all controls editable', async () => {
    apiFetch.mockResolvedValueOnce({ jobs: [cronJob(), cronJob({ id: 'job-other-project', name: 'Other project job', project_name: 'other' })] });

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        activeSession="deck_cd_brain"
        sharedScope
        readOnly={false}
        onBack={vi.fn()}
      />,
    );

    expect(await screen.findByText('Current job')).toBeDefined();
    expect(await screen.findByText('Other project job')).toBeDefined();
    expect(apiFetch).toHaveBeenCalledWith('/api/cron?serverId=srv-current');
    expect(screen.getByTitle('cron.create')).toBeDefined();
    expect((screen.getAllByText('▶')[0] as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getAllByText('✎')[0] as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getAllByText('✕')[0] as HTMLButtonElement).disabled).toBe(false);
  });

  it('lists whole-server jobs for a shared viewer without inheriting the active session', async () => {
    apiFetch.mockResolvedValueOnce({ jobs: [cronJob(), cronJob({ id: 'job-other-project', name: 'Other project job', project_name: 'other' })] });

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        activeSession="deck_cd_brain"
        sharedScope
        readOnly
        onBack={vi.fn()}
      />,
    );

    expect(await screen.findByText('Current job')).toBeDefined();
    expect(await screen.findByText('Other project job')).toBeDefined();
    expect(apiFetch).toHaveBeenCalledWith('/api/cron?serverId=srv-current');
    expect(screen.queryByTitle('cron.create')).toBeNull();
    expect((screen.getAllByText('▶')[0] as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getAllByText('✎')[0] as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getAllByText('✕')[0] as HTMLButtonElement).disabled).toBe(true);
  });

  it('renders other-tab jobs as read-only', async () => {
    apiFetch.mockResolvedValueOnce({
      jobs: [{
        id: 'job-2',
        server_id: 'srv-current',
        name: 'Other tab job',
        cron_expr: '0 9 * * *',
        project_name: 'other',
        target_role: 'brain',
        target_session_name: null,
        action: JSON.stringify({ type: 'command', command: 'hello' }),
        status: 'active',
        last_run_at: null,
        next_run_at: null,
        expires_at: null,
        created_at: Date.now(),
      }],
    });

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        onBack={vi.fn()}
        servers={[{ id: 'srv-current', name: 'Current' }]}
      />,
    );

    expect(await screen.findByText('Other tab job')).toBeDefined();
    expect(screen.getByText('cron.read_only')).toBeDefined();
    expect((screen.getByText('✎') as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps same-context jobs editable', async () => {
    apiFetch.mockResolvedValueOnce({
      jobs: [{
        id: 'job-3',
        server_id: 'srv-current',
        name: 'Current job',
        cron_expr: '0 9 * * *',
        project_name: 'cd',
        target_role: 'brain',
        target_session_name: null,
        action: JSON.stringify({ type: 'command', command: 'hello' }),
        status: 'active',
        last_run_at: null,
        next_run_at: null,
        expires_at: null,
        created_at: Date.now(),
      }],
    });

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        onBack={vi.fn()}
        servers={[{ id: 'srv-current', name: 'Current' }]}
      />,
    );

    expect(await screen.findByText('Current job')).toBeDefined();
    expect(screen.queryByText('cron.read_only')).toBeNull();
    expect((screen.getByText('✎') as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows send action target and message in the list and edit form', async () => {
    apiFetch.mockResolvedValueOnce({
      jobs: [cronJob({
        id: 'send-job',
        name: 'Send reminder',
        target_session_name: 'deck_sub_52123h2r',
        action: JSON.stringify({
          type: 'send',
          target: 'deck_sub_audit',
          message: 'line one\nline two',
          reply: true,
        }),
      })],
    });

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        onBack={vi.fn()}
        servers={[{ id: 'srv-current', name: 'Current' }]}
      />,
    );

    expect(await screen.findByText('Send reminder')).toBeDefined();
    expect(screen.getByText((_text, node) => node?.textContent === 'common.send → deck_sub_audit: line one line two')).toBeDefined();

    fireEvent.click(screen.getByText('✎'));

    expect(screen.getByDisplayValue('deck_sub_audit')).toBeDefined();
    expect((screen.getByPlaceholderText('cron.send_message_placeholder') as HTMLTextAreaElement).value).toBe('line one\nline two');
    expect((screen.getByLabelText('cron.send_reply') as HTMLInputElement).checked).toBe(true);
  });

  it.each([undefined, false, true])('exposes and saves manual-command idle policy when editing %s', async (onlyWhenIdle) => {
    apiFetch.mockResolvedValueOnce({ jobs: [cronJob({ action: JSON.stringify({ type: 'command', command: 'check', onlyWhenIdle }) })] })
      .mockResolvedValue({ jobs: [] });
    render(<CronManager serverId="srv-current" projectName="cd" sessions={sessions} onBack={vi.fn()} />);
    await screen.findByText('Current job');
    fireEvent.click(screen.getByText('✎'));
    const option = screen.getByLabelText(/cron.send_only_when_idle/) as HTMLInputElement;
    expect(option.checked).toBe(onlyWhenIdle !== false);
    fireEvent.click(option);
    fireEvent.click(screen.getByText('cron.mode_advanced'));
    fireEvent.input(screen.getByPlaceholderText('0 9 * * 1-5'), { target: { value: '0 11 * * *' } });
    expect(option.checked).toBe(onlyWhenIdle === false);
    fireEvent.click(screen.getByText('cron.save'));
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/cron/job-1', expect.objectContaining({ method: 'PUT' })));
    const call = apiFetch.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(call?.[1]?.body)).action).toMatchObject({ type: 'command', onlyWhenIdle: onlyWhenIdle === false });
  });

  it('creates a direct-message cron for the active session without a second recipient', async () => {
    apiFetch
      .mockResolvedValueOnce({ jobs: [] })
      .mockResolvedValueOnce({})
      .mockResolvedValue({ jobs: [] });

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        activeSession="deck_sub_52123h2r"
        onBack={vi.fn()}
        servers={[{ id: 'srv-current', name: 'Current' }]}
      />,
    );

    expect(await screen.findByText('cron.no_tasks')).toBeDefined();
    fireEvent.click(screen.getByTitle('cron.create'));

    fireEvent.input(screen.getByPlaceholderText('cron.name_placeholder'), { target: { value: 'Direct check' } });
    fireEvent.input(screen.getByPlaceholderText('0 9 * * 1-5'), { target: { value: '0 11 * * *' } });
    fireEvent.input(screen.getByPlaceholderText('cron.send_message_placeholder'), { target: { value: 'Please check this task' } });
    expect((screen.getByLabelText(/cron.send_only_when_idle/) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByText('cron.save'));

    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/cron', expect.objectContaining({ method: 'POST' })));
    const createCall = apiFetch.mock.calls.find(([url]) => url === '/api/cron');
    const payload = JSON.parse(String(createCall?.[1]?.body));
    expect(payload).toMatchObject({
      name: 'Direct check',
      cronExpr: '0 11 * * *',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      targetRole: 'brain',
      targetSessionName: 'deck_sub_52123h2r',
      completionPolicy: 'recurring',
      action: {
        type: 'command',
        command: 'Please check this task',
        onlyWhenIdle: true,
      },
    });
    expect(screen.queryByPlaceholderText('cron.send_target_placeholder')).toBeNull();
  });

  it('edits and persists the explicit cron lifecycle policy', async () => {
    apiFetch
      .mockResolvedValueOnce({
        jobs: [cronJob({
          id: 'bounded-job',
          name: 'Bounded work',
          completion_policy: 'until_complete',
          action: JSON.stringify({
            type: 'command',
            command: 'hello',
            selfManaged: true,
            managedTargetOnly: true,
            cronControl: {
              contractId: 'supervision_cron_control_v2',
              version: 2,
              scheduleId: 'bounded-job',
              constraints: { authorization: 'user_authorized_scheduled_execution' },
            },
          }),
        })],
      })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValue({ jobs: [] });

    const { container } = render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        onBack={vi.fn()}
        servers={[{ id: 'srv-current', name: 'Current' }]}
      />,
    );

    expect(await screen.findByText('Bounded work')).toBeDefined();
    expect(screen.getByText('cron.completion_until_complete')).toBeDefined();
    fireEvent.click(screen.getByText('✎'));

    const lifecycleSelect = Array.from(container.querySelectorAll('select'))
      .find((select) => select.value === 'until_complete') as HTMLSelectElement | undefined;
    expect(lifecycleSelect).toBeDefined();
    fireEvent.input(lifecycleSelect!, { target: { value: 'recurring' } });
    await screen.findByText('cron.completion_recurring_help');
    fireEvent.input(lifecycleSelect!, { target: { value: 'until_complete' } });
    await screen.findByText('cron.completion_until_complete_help');
    fireEvent.click(screen.getByText('cron.save'));

    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith(
      '/api/cron/bounded-job',
      expect.objectContaining({ method: 'PUT' }),
    ));
    const updateCall = apiFetch.mock.calls.find(([url]) => url === '/api/cron/bounded-job');
    expect(JSON.parse(String(updateCall?.[1]?.body))).toMatchObject({
      completionPolicy: 'until_complete',
      action: {
        type: 'command',
        selfManaged: true,
        managedTargetOnly: true,
        cronControl: {
          contractId: 'supervision_cron_control_v2',
          version: 2,
          scheduleId: 'bounded-job',
          constraints: { authorization: 'user_authorized_scheduled_execution' },
        },
      },
    });
  });

  it('shows persisted expiration timestamps in the browser local timezone when editing', async () => {
    const expiresAt = Date.UTC(2026, 5, 1, 2, 47, 30);
    apiFetch.mockResolvedValueOnce({
      jobs: [cronJob({
        id: 'expiring-job',
        name: 'Expiring job',
        expires_at: expiresAt,
      })],
    });

    const { container } = render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        onBack={vi.fn()}
        servers={[{ id: 'srv-current', name: 'Current' }]}
      />,
    );

    expect(await screen.findByText('Expiring job')).toBeDefined();
    fireEvent.click(screen.getByText('✎'));

    const expiresInput = container.querySelector('input[type="datetime-local"]') as HTMLInputElement;
    expect(expiresInput.value).toBe(expectedDateTimeLocalValue(expiresAt));
  });

  it('allows cron commands below 5000 chars and blocks longer inline commands with a file-reference hint', async () => {
    apiFetch.mockResolvedValueOnce({ jobs: [] });

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        onBack={vi.fn()}
        servers={[{ id: 'srv-current', name: 'Current' }]}
      />,
    );

    await waitFor(() => {
      expect(apiFetch).toHaveBeenCalledWith('/api/cron?serverId=srv-current&projectName=cd');
    });

    fireEvent.click(screen.getByTitle('cron.create'));

    const nameInput = screen.getByPlaceholderText('cron.name_placeholder') as HTMLInputElement;
    fireEvent.input(nameInput, { target: { value: 'Long prompt job' } });

    const cronExprInput = screen.getByPlaceholderText('0 9 * * 1-5') as HTMLInputElement;
    fireEvent.input(cronExprInput, { target: { value: '0 9 * * *' } });

    const textarea = screen.getByPlaceholderText('cron.send_message_placeholder') as HTMLTextAreaElement;
    const allowedCommand = '早上好主人！'.repeat(500);
    fireEvent.input(textarea, { target: { value: allowedCommand } });

    expect(screen.getByText('3000/5000')).toBeDefined();
    expect(screen.queryByText(/Too long for inline entry/)).toBeNull();

    const longCommand = '早上好主人！'.repeat(850);
    fireEvent.input(textarea, { target: { value: longCommand } });

    expect(screen.getByText('5100/5000 · Too long for inline entry. Write it to a file and reference it with @/path/to/file.')).toBeDefined();

    fireEvent.click(screen.getByText('cron.save'));

    expect(screen.getByText('Command is too long (5100/5000). Write the prompt to a file and reference it directly with @/path/to/file.')).toBeDefined();
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it('pauses, resumes, triggers, deletes, and reloads current-context jobs with two-step ConfirmButton', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    const activeJob = cronJob({ id: 'active-job', name: 'Active job', status: 'active' });
    const pausedJob = cronJob({ id: 'paused-job', name: 'Paused job', status: 'paused' });
    apiFetch
      .mockResolvedValueOnce({ jobs: [activeJob, pausedJob] })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ jobs: [activeJob, pausedJob] })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ jobs: [activeJob, pausedJob] })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ jobs: [activeJob, pausedJob] })
      .mockResolvedValueOnce({ ok: true });

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        onBack={vi.fn()}
        servers={[{ id: 'srv-current', name: 'Current' }]}
      />,
    );

    expect(await screen.findByText('Active job')).toBeDefined();

    fireEvent.click(screen.getByText('cron.pause'));
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/cron/active-job/status', expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ status: 'paused' }),
    })));

    fireEvent.click(screen.getByText('cron.resume'));
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/cron/paused-job/status', expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ status: 'active' }),
    })));

    const callsBeforeTrigger = apiFetch.mock.calls.length;
    const triggerBtn = screen.getAllByText('▶')[0] as HTMLButtonElement;
    expect(triggerBtn.className).toContain('cron-btn--icon');
    fireEvent.click(triggerBtn);
    expect(apiFetch).toHaveBeenCalledTimes(callsBeforeTrigger);
    expect(triggerBtn.getAttribute('data-armed')).toBe('true');
    expect(triggerBtn.className).toContain('cron-btn--sm');
    expect(triggerBtn.className).not.toContain('cron-btn--icon');
    expect(triggerBtn.getAttribute('title')).toBe('cron.confirm_trigger');
    expect(triggerBtn.getAttribute('aria-label')).toBe('cron.confirm_trigger');
    expect(screen.getByText('cron.confirm_trigger_short')).toBeDefined();

    fireEvent.click(triggerBtn);
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/cron/active-job/trigger', expect.objectContaining({ method: 'POST' })));

    const callsBeforeDelete = apiFetch.mock.calls.length;
    const deleteBtn = screen.getAllByText('✕')[0] as HTMLButtonElement;
    expect(deleteBtn.className).toContain('cron-btn--icon');
    fireEvent.click(deleteBtn);
    expect(apiFetch).toHaveBeenCalledTimes(callsBeforeDelete);
    expect(deleteBtn.getAttribute('data-armed')).toBe('true');
    expect(deleteBtn.className).toContain('cron-btn--sm');
    expect(deleteBtn.className).not.toContain('cron-btn--icon');
    expect(deleteBtn.getAttribute('title')).toBe('cron.confirm_delete');
    expect(deleteBtn.getAttribute('aria-label')).toBe('cron.confirm_delete');
    expect(screen.getByText('cron.confirm_delete_short')).toBeDefined();

    fireEvent.click(deleteBtn);
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/cron/active-job', expect.objectContaining({ method: 'DELETE' })));
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('hides the p2p action entry when creating cron jobs', async () => {
    apiFetch.mockResolvedValueOnce({ jobs: [] });
    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        onBack={vi.fn()}
        servers={[{ id: 'srv-current', name: 'Current' }]}
      />,
    );

    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/cron?serverId=srv-current&projectName=cd'));
    fireEvent.click(screen.getByTitle('cron.create'));

    expect(screen.queryByLabelText('cron.action_p2p')).toBeNull();
    expect(screen.queryByLabelText('cron.action_command')).toBeNull();
    expect(screen.queryByLabelText('common.send')).toBeNull();
    expect(screen.getByPlaceholderText('cron.send_message_placeholder')).toBeDefined();
    expect(screen.queryByPlaceholderText('cron.send_target_placeholder')).toBeNull();
    expect(screen.queryByPlaceholderText('cron.p2p_topic_placeholder')).toBeNull();
  });

  it('edits legacy p2p jobs, keeps their action type read-only, and maps cron validation errors', async () => {
    apiFetch
      .mockResolvedValueOnce({ jobs: [cronJob({
        id: 'edit-job',
        name: 'Editable p2p',
        cron_expr: '0 9 * * 1-5',
        action: JSON.stringify({ type: 'p2p', topic: 'Old topic', mode: 'review', rounds: 2, participants: ['brain'] }),
      })] })
      .mockRejectedValueOnce(new Error('invalid_cron_expression'));

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        onBack={vi.fn()}
        servers={[{ id: 'srv-current', name: 'Current' }]}
      />,
    );

    expect(await screen.findByText('Editable p2p')).toBeDefined();
    fireEvent.click(screen.getByText('✎'));

    const p2pAction = screen.getByLabelText('cron.action_p2p') as HTMLInputElement;
    expect(p2pAction.disabled).toBe(true);
    expect(screen.queryByLabelText('cron.action_command')).toBeNull();
    const topicInput = screen.getByPlaceholderText('cron.p2p_topic_placeholder') as HTMLTextAreaElement;
    expect(topicInput.value).toBe('Old topic');

    fireEvent.click(screen.getByText('cron.mode_advanced'));
    fireEvent.input(screen.getByPlaceholderText('0 9 * * 1-5'), { target: { value: 'bad cron' } });
    fireEvent.input(topicInput, { target: { value: 'Updated topic' } });
    fireEvent.click(screen.getByText('cron.save'));

    await waitFor(() => expect(screen.getByText('cron.invalid_cron')).toBeDefined());
    expect(apiFetch).toHaveBeenCalledWith('/api/cron/edit-job', expect.objectContaining({
      method: 'PUT',
      body: expect.stringContaining('"topic":"Updated topic"'),
    }));
    const updateCall = apiFetch.mock.calls.find(([url]) => url === '/api/cron/edit-job');
    expect(JSON.parse(String(updateCall?.[1]?.body)).timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it('opens job history, execution details, p2p discussions, and session navigation links', async () => {
    const onViewDiscussion = vi.fn();
    const onNavigateSession = vi.fn();
    apiFetch
      .mockResolvedValueOnce({ jobs: [cronJob({ id: 'history-job', name: 'History job' })] })
      .mockResolvedValueOnce({
        executions: [
          { id: 'exec-1', status: 'dispatched', detail: '## Result\nLine one', created_at: Date.now() },
          { id: 'exec-2', status: 'manual_trigger', detail: 'p2p:file-123', created_at: Date.now() },
        ],
      });

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        onBack={vi.fn()}
        onViewDiscussion={onViewDiscussion}
        onNavigateSession={onNavigateSession}
        servers={[{ id: 'srv-current', name: 'Current' }]}
      />,
    );

    expect(await screen.findByText('History job')).toBeDefined();
    fireEvent.click(screen.getAllByText('cron.history').at(-1)!);

    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/cron/history-job/executions?limit=20'));
    fireEvent.click(screen.getByText('cron.view_discussion'));
    expect(onViewDiscussion).toHaveBeenCalledWith('file-123');

    fireEvent.click(screen.getAllByText('cron.go_to_session →')[0]);
    expect(onNavigateSession).toHaveBeenCalledWith('deck_cd_brain', undefined);

    fireEvent.click(screen.getAllByText('cron.history').at(-1)!);
    const detailPreview = await screen.findByText((_text, node) => node?.textContent === '## Result\nLine one');
    fireEvent.click(detailPreview);
    expect(screen.getByText('cron.final_output')).toBeDefined();
    fireEvent.click(screen.getAllByText('cron.go_and_quote →').at(-1)!);
    expect(onNavigateSession).toHaveBeenCalledWith('deck_cd_brain', '## Result\nLine one');
  });

  it('keeps execution prompts to a compact one-line summary', async () => {
    const longPrompt = `Inspect the deployment and summarize only the final result ${'without showing this repeated context '.repeat(8)}`;
    apiFetch
      .mockResolvedValueOnce({ jobs: [cronJob({ id: 'job-compact', name: 'Compact prompt job' })] })
      .mockResolvedValueOnce({
        executions: [{
          id: 'compact-1',
          job_id: 'job-compact',
          job_name: 'Compact prompt job',
          server_id: 'srv-current',
          project_name: 'cd',
          cron_expr: '0 9 * * *',
          target_role: 'brain',
          target_session_name: null,
          action: JSON.stringify({ type: 'command', command: longPrompt }),
          status: 'dispatched',
          detail: 'Final result only',
          created_at: Date.now(),
        }],
      });

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        onBack={vi.fn()}
      />,
    );

    expect(await screen.findByText('Compact prompt job')).toBeDefined();
    fireEvent.click(screen.getAllByText('cron.history')[0]);
    await screen.findByText('Final result only');

    expect(screen.queryByText(longPrompt)).toBeNull();
    expect(screen.getByText((text) => text.startsWith('Inspect the deployment') && text.endsWith('…'))).toBeDefined();
  });

  it('shows only the latest snapshot for legacy cumulative execution output', async () => {
    const snapshots = ['主人开始今日任务', '主人开始今日任务执行', '主人开始今日任务执行并检查', '主人开始今日任务执行并检查结果', '主人开始今日任务执行并检查结果完成。'];
    apiFetch
      .mockResolvedValueOnce({ jobs: [cronJob({ id: 'legacy-stream', name: 'Legacy stream' })] })
      .mockResolvedValueOnce({
        executions: [{
          id: 'legacy-stream-exec',
          status: 'dispatched',
          detail: snapshots.join('\n'),
          created_at: Date.now(),
        }],
      });

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        onBack={vi.fn()}
      />,
    );

    expect(await screen.findByText('Legacy stream')).toBeDefined();
    fireEvent.click(screen.getAllByText('cron.history').at(-1)!);
    expect(await screen.findByText(snapshots.at(-1)!)).toBeDefined();
    expect(screen.queryByText(snapshots.join('\n'))).toBeNull();
  });

  it('loads cross-job executions and switches latest/all modes across servers', async () => {
    const onViewDiscussion = vi.fn();
    const onNavigateSession = vi.fn();
    apiFetch
      .mockResolvedValueOnce({ jobs: [cronJob({ id: 'job-cross', name: 'Cross job' })] })
      .mockResolvedValueOnce({
        executions: [{
          id: 'cross-1',
          job_id: 'job-cross',
          job_name: 'Cross job',
          server_id: 'srv-current',
          project_name: 'cd',
          cron_expr: '0 9 * * *',
          target_role: 'brain',
          target_session_name: null,
          action: JSON.stringify({ type: 'command', command: 'hello' }),
          status: 'dispatched',
          detail: 'Cross detail',
          created_at: Date.now(),
        }],
      })
      .mockResolvedValueOnce({
        executions: [{
          id: 'cross-2',
          job_id: 'job-cross',
          job_name: 'Cross p2p',
          server_id: 'srv-other',
          project_name: 'cd',
          cron_expr: '*/5 * * * *',
          target_role: 'brain',
          action: JSON.stringify({ type: 'p2p', mode: 'review' }),
          status: 'manual_trigger',
          detail: 'p2p:file-456',
          created_at: Date.now(),
        }],
      })
      .mockResolvedValueOnce({ jobs: [cronJob({ id: 'job-cross', name: 'Cross job' })] });

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        onBack={vi.fn()}
        onViewDiscussion={onViewDiscussion}
        onNavigateSession={onNavigateSession}
        servers={[{ id: 'srv-current', name: 'Current' }, { id: 'srv-other', name: 'Other' }]}
      />,
    );

    expect(await screen.findByText('Cross job')).toBeDefined();
    fireEvent.click(screen.getAllByText('cron.history')[0]);

    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/cron/executions?mode=latest&serverId=srv-current'));
    fireEvent.click(screen.getByText('Cross detail'));
    fireEvent.click(screen.getAllByText('cron.go_and_quote →').at(-1)!);
    expect(onNavigateSession).toHaveBeenCalledWith('deck_cd_brain', 'Cross detail');

    fireEvent.click(screen.getByText('cron.exec_all'));
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/cron/executions?mode=all&serverId=srv-current'));

    fireEvent.click(screen.getByLabelText('cron.show_all_servers'));
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/cron?'));
    expect(localStorage.getItem('rcc_cron_show_all')).toBe('1');
  });

  it('refetches the jobs list when the window regains focus (external/MCP cron)', async () => {
    apiFetch
      .mockResolvedValueOnce({ jobs: [cronJob({ id: 'job-1', name: 'First job' })] })
      .mockResolvedValue({ jobs: [cronJob({ id: 'job-1', name: 'First job' }), cronJob({ id: 'job-2', name: 'MCP job' })] });

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        onBack={vi.fn()}
        servers={[{ id: 'srv-current', name: 'Current' }]}
      />,
    );

    expect(await screen.findByText('First job')).toBeDefined();
    expect(screen.queryByText('MCP job')).toBeNull();

    // A cron created externally (e.g. via MCP) isn't pushed here; regaining
    // window focus must silently refetch and surface it without a page reload.
    window.dispatchEvent(new Event('focus'));

    expect(await screen.findByText('MCP job')).toBeDefined();
  });

  it('refetches when the server pushes a cron resource.changed event (e.g. MCP create)', async () => {
    let wsHandler: ((msg: unknown) => void) | null = null;
    const ws = {
      onMessage: (fn: (msg: unknown) => void) => { wsHandler = fn; return () => { wsHandler = null; }; },
    } as unknown as WsClient;

    apiFetch
      .mockResolvedValueOnce({ jobs: [cronJob({ id: 'job-1', name: 'First job' })] })
      .mockResolvedValue({ jobs: [cronJob({ id: 'job-1', name: 'First job' }), cronJob({ id: 'job-2', name: 'MCP job' })] });

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        onBack={vi.fn()}
        servers={[{ id: 'srv-current', name: 'Current' }]}
        ws={ws}
      />,
    );

    expect(await screen.findByText('First job')).toBeDefined();
    expect(screen.queryByText('MCP job')).toBeNull();

    // The server pushes a cron change (any source, incl. MCP) → list refetches.
    wsHandler?.({ type: RESOURCE_EVENT_MSG.CHANGED, topic: RESOURCE_TOPICS.cron, serverId: 'srv-current' });

    expect(await screen.findByText('MCP job')).toBeDefined();
  });

  it('renders onlyWhenIdle badge for send action when enabled explicitly or inferred from short interval', async () => {
    apiFetch.mockResolvedValueOnce({
      jobs: [
        cronJob({
          id: 'job-send-short',
          name: 'Short send job',
          cron_expr: '*/5 * * * *',
          action: JSON.stringify({ type: 'send', target: 'w1', message: 'check' }),
        }),
        cronJob({
          id: 'job-send-explicit-false',
          name: 'Send explicit false',
          cron_expr: '*/5 * * * *',
          action: JSON.stringify({ type: 'send', target: 'w1', message: 'check', onlyWhenIdle: false }),
        }),
        cronJob({
          id: 'job-send-explicit-true',
          name: 'Send explicit true',
          cron_expr: '0 9 * * *',
          action: JSON.stringify({ type: 'send', target: 'w1', message: 'check', onlyWhenIdle: true }),
        }),
      ],
    });

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        onBack={vi.fn()}
      />,
    );

    expect(await screen.findByText('Short send job')).toBeDefined();
    expect(screen.getByText('Send explicit false')).toBeDefined();
    expect(screen.getByText('Send explicit true')).toBeDefined();

    // 2 badges rendered (Short send job inferred + Send explicit true)
    const badges = screen.getAllByText('cron.only_when_idle_badge');
    expect(badges.length).toBe(2);
  });

  it('displays creator/maintainer provenance across task cards, history, detail, and edit panels and degrades cleanly when omitted', async () => {
    const clipboardWrite = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: clipboardWrite },
      configurable: true,
    });

    apiFetch
      .mockResolvedValueOnce({
        jobs: [
          cronJob({
            id: 'job-owner',
            name: 'Owner Created Cron',
            creator_user_id: 'usr-owner',
            creator_name: 'Alice Owner',
            creator_is_shared: false,
          }),
          cronJob({
            id: 'job-participant',
            name: 'Participant Created Cron',
            creator_user_id: 'usr-part',
            creator_name: 'Bob Participant',
            creator_is_shared: true,
          }),
          cronJob({
            id: 'job-legacy',
            name: 'Legacy No Creator Cron',
          }),
        ],
      })
      .mockResolvedValueOnce({
        executions: [
          {
            id: 'exec-part-1',
            status: 'dispatched',
            detail: 'Detailed cron execution output body',
            created_at: Date.now(),
          },
        ],
      })
      .mockResolvedValueOnce({
        executions: [
          {
            id: 'cross-exec-1',
            job_id: 'job-participant',
            job_name: 'Participant Created Cron',
            server_id: 'srv-current',
            project_name: 'cd',
            cron_expr: '0 9 * * *',
            target_role: 'brain',
            target_session_name: null,
            action: JSON.stringify({ type: 'command', command: 'hello' }),
            status: 'dispatched',
            detail: 'Cross execution output',
            created_at: Date.now(),
            creator_user_id: 'usr-part',
            creator_name: 'Bob Participant',
            creator_is_shared: true,
          },
        ],
      });

    const { container } = render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        onBack={vi.fn()}
      />,
    );

    expect(await screen.findByText('Owner Created Cron')).toBeDefined();
    expect(screen.getByText('Alice Owner')).toBeDefined();
    expect(screen.getByText('cron.creator_owner')).toBeDefined();
    expect(screen.getByText('Bob Participant')).toBeDefined();
    expect(screen.getByText('cron.creator_participant')).toBeDefined();
    expect(screen.getByText('Legacy No Creator Cron')).toBeDefined();
    expect(container.textContent).not.toContain('undefined');

    // Open edit panel for participant job -> edit form header displays creator provenance
    const editButtons = screen.getAllByText('✎');
    fireEvent.click(editButtons[1]);
    expect(await screen.findByText('cron.last_modified_by:')).toBeDefined();
    fireEvent.click(screen.getByText('cron.cancel'));

    // Open job history -> summary header + detail view show creator and copy button works
    const historyButtons = screen.getAllByText('cron.history');
    // historyButtons[0] is the top tab button; task card buttons follow in order
    fireEvent.click(historyButtons[2]);
    expect(await screen.findByText('Detailed cron execution output body')).toBeDefined();
    expect(screen.getAllByText('Bob Participant').length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByText('Detailed cron execution output body'));
    expect(await screen.findByText('cron.final_output')).toBeDefined();
    expect(screen.getAllByText('Bob Participant').length).toBeGreaterThanOrEqual(3);

    fireEvent.click(screen.getByText('cron.copy_output'));
    expect(clipboardWrite).toHaveBeenCalledWith('Detailed cron execution output body');
    expect(screen.getByText('cron.copied')).toBeDefined();

    // Switch to cross-job history tab -> execution card displays creator
    fireEvent.click(historyButtons[0]);
    expect(await screen.findByText('Cross execution output')).toBeDefined();
    expect(screen.getAllByText('Bob Participant').length).toBeGreaterThanOrEqual(1);
  });

  it('disarms CronManager Trigger and Delete ConfirmButtons on Escape, outside click, resetKey change, and disabled state', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    const firstJob = cronJob({ id: 'job-first', name: 'First Job', status: 'active' });
    const secondJob = cronJob({ id: 'job-second', name: 'Second Job', status: 'active' });
    let wsHandler: ((msg: any) => void) | null = null;
    const mockWs = {
      onMessage: vi.fn((fn: (msg: any) => void) => {
        wsHandler = fn;
        return () => { if (wsHandler === fn) wsHandler = null; };
      }),
    } as unknown as WsClient;

    apiFetch
      .mockResolvedValueOnce({ jobs: [firstJob] })
      .mockResolvedValueOnce({ jobs: [secondJob] });

    const { rerender } = render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        ws={mockWs}
        onBack={vi.fn()}
      />,
    );

    expect(await screen.findByText('First Job')).toBeDefined();
    const callsInitial = apiFetch.mock.calls.length;

    // 1. Escape disarms armed trigger button
    const triggerBtn = screen.getByText('▶') as HTMLButtonElement;
    fireEvent.click(triggerBtn);
    expect(triggerBtn.getAttribute('data-armed')).toBe('true');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(triggerBtn.getAttribute('data-armed')).toBeNull();

    // 2. Outside click disarms armed delete button
    const deleteBtn = screen.getByText('✕') as HTMLButtonElement;
    fireEvent.click(deleteBtn);
    expect(deleteBtn.getAttribute('data-armed')).toBe('true');
    fireEvent.click(document.body);
    expect(deleteBtn.getAttribute('data-armed')).toBeNull();

    // 3. Disarms when job list changes and resetKey shifts (job-first -> job-second)
    fireEvent.click(deleteBtn);
    expect(deleteBtn.getAttribute('data-armed')).toBe('true');
    wsHandler?.({ type: RESOURCE_EVENT_MSG.CHANGED, topic: RESOURCE_TOPICS.cron, serverId: 'srv-current' });
    expect(await screen.findByText('Second Job')).toBeDefined();
    const newDeleteBtn = screen.getByText('✕') as HTMLButtonElement;
    expect(newDeleteBtn.getAttribute('data-armed')).toBeNull();

    // 4. Disarms when switching to readOnly
    fireEvent.click(newDeleteBtn);
    expect(newDeleteBtn.getAttribute('data-armed')).toBe('true');
    rerender(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        ws={mockWs}
        readOnly
        onBack={vi.fn()}
      />,
    );
    expect(newDeleteBtn.disabled).toBe(true);
    expect(newDeleteBtn.getAttribute('data-armed')).toBeNull();
    expect(apiFetch).toHaveBeenCalledTimes(callsInitial + 1);
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('shows pending retry/delivery status instead of expired while delivery is pending, and renders retrying execution status', async () => {
    const pastExpiry = Date.now() - 60_000;
    const retryingJob = cronJob({
      id: 'job-retrying',
      name: 'xrvd8de2_xop_inject_0001',
      status: 'active',
      expires_at: pastExpiry,
      next_run_at: pastExpiry + 120_000,
      has_pending_delivery: true,
      pending_delivery_status: 'awaiting_retry',
    } as any);
    const pendingExpiredJob = cronJob({
      id: 'job-pending-exp',
      name: 'PendingExpiredJob',
      status: 'expired',
      expires_at: pastExpiry,
      has_pending_delivery: true,
      pending_delivery_status: 'pending_dispatch',
    } as any);

    apiFetch
      .mockResolvedValueOnce({ jobs: [retryingJob, pendingExpiredJob] })
      .mockResolvedValueOnce({
        executions: [
          { id: 'exec-retry', status: 'awaiting_retry', detail: 'Cron target session is busy: cdn-m (streaming)', created_at: Date.now() },
          { id: 'exec-awaiting', status: 'dispatched', receipt_state: 'awaiting_receipt', detail: null, created_at: Date.now() - 500 },
          { id: 'exec-sent', status: 'dispatched', receipt_state: 'confirmed', detail: 'Delivered after idle', created_at: Date.now() - 1000 },
        ],
      });

    render(
      <CronManager
        serverId="srv-current"
        projectName="cd"
        sessions={sessions}
        subSessions={subSessions}
        onBack={vi.fn()}
      />,
    );

    expect(await screen.findByText('cron.pending_retry')).toBeDefined();
    expect(screen.getByText('cron.pending_delivery')).toBeDefined();
    expect(screen.queryByText('cron.expired')).toBeNull();

    const historyBtns = screen.getAllByText('cron.history');
    fireEvent.click(historyBtns[0]!);
    expect(await screen.findByText('cron.status_awaiting_retry')).toBeDefined();
    expect(screen.getByText('cron.status_awaiting_receipt')).toBeDefined();
    expect(screen.getByText('cron.status_sent')).toBeDefined();
    expect(screen.getByText('Delivered after idle')).toBeDefined();
  });
});

