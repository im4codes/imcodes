/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/preact';
import { __resetPrefCacheForTests } from '../../src/hooks/usePref.js';
import { resetReconnectOutboxForTests } from '../../src/util/reconnect-send-outbox.js';

if (!HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = vi.fn();
}

vi.mock('react-i18next', async () =>
  (await import('./helpers/session-controls-harness.js')).createI18nMock());
vi.mock('../../src/api/agent-skills.js', async () =>
  (await import('./helpers/session-controls-harness.js')).createAgentSkillsMock());
vi.mock('../../src/components/QuickInputPanel.js', async () =>
  (await import('./helpers/session-controls-harness.js')).createQuickInputPanelMock());
vi.mock('../../src/components/VoiceOverlay.js', async () =>
  (await import('./helpers/session-controls-harness.js')).createVoiceOverlayMock());
vi.mock('../../src/components/AtPicker.js', async () =>
  (await import('./helpers/session-controls-harness.js')).createAtPickerMock());
vi.mock('../../src/components/file-browser-lazy.js', async () =>
  (await import('./helpers/session-controls-harness.js')).createFileBrowserMock());
vi.mock('../../src/api.js', async () =>
  (await import('./helpers/session-controls-harness.js')).createApiMock());

import { SessionControls } from '../../src/components/SessionControls.js';
import {
  makeWs,
  makeQuickData,
  makeSession,
  setupSessionControlsAfterEach,
  setupSessionControlsBeforeEach,
} from './helpers/session-controls-harness.js';

describe('SessionControls collapsed queue pill variants', () => {
  beforeEach(() => {
    resetReconnectOutboxForTests();
    setupSessionControlsBeforeEach();
  });

  afterEach(() => {
    resetReconnectOutboxForTests();
    setupSessionControlsAfterEach(__resetPrefCacheForTests);
  });

  it('shows failed-only collapsed pill and still exposes retry/delete when expanded', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv-1"
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'idle',
          transportPendingMessageEntries: [],
          failedMessageEntries: [
            { clientMessageId: 'f1', text: 'stale failed send' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'hide' }));
    const pill = screen.getByRole('button', { name: '1 failed' });
    expect(pill.className).toContain('controls-queued-pill--failed');
    expect(pill.className).not.toContain('controls-queued-pill--mixed');

    fireEvent.click(pill);
    expect(screen.getByText('stale failed send')).toBeDefined();
    expect(screen.getByRole('button', { name: /retrySend/i })).toBeDefined();
    expect(screen.getByRole('button', { name: 'delete' })).toBeDefined();
  });

  it('shows queued-only collapsed pill without failed modifier', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv-1"
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessageVersion: 1,
          transportPendingMessageEntries: [
            { clientMessageId: 'p1', text: 'live pending send' },
          ],
          failedMessageEntries: [],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'hide' }));
    const pill = screen.getByRole('button', { name: '1 queued' });
    expect(pill.className).toBe('controls-queued-pill');
  });

  it('shows mixed collapsed pill when both queued and failed entries exist', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv-1"
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessageVersion: 2,
          transportPendingMessageEntries: [
            { clientMessageId: 'p1', text: 'live pending send' },
          ],
          failedMessageEntries: [
            { clientMessageId: 'f1', text: 'stale failed send' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'hide' }));
    const pill = screen.getByRole('button', { name: '1 queued · 1 failed' });
    expect(pill.className).toContain('controls-queued-pill--mixed');
  });

  it('renders no pill when both queued and failed lists are empty', () => {
    const ws = makeWs();
    const { container } = render(
      <SessionControls
        ws={ws as any}
        serverId="srv-1"
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'idle',
          transportPendingMessageEntries: [],
          failedMessageEntries: [],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(container.querySelector('.controls-queued-pill')).toBeNull();
  });
});
