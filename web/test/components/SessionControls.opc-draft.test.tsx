/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor, act } from '@testing-library/preact';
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

import { SessionControls, readComposerElementText } from '../../src/components/SessionControls.js';
import {
  __resetOpcHubStoreForTests,
  requestCeoPromptDraft,
} from '../../src/stores/opc-hub-store.js';
import {
  makeWs,
  makeQuickData,
  makeSession,
  setupSessionControlsAfterEach,
  setupSessionControlsBeforeEach,
} from './helpers/session-controls-harness.js';

describe('SessionControls OPC pendingCeoDraft consumer', () => {
  beforeEach(() => {
    resetReconnectOutboxForTests();
    __resetOpcHubStoreForTests();
    setupSessionControlsBeforeEach();
  });

  afterEach(() => {
    resetReconnectOutboxForTests();
    __resetOpcHubStoreForTests();
    setupSessionControlsAfterEach(__resetPrefCacheForTests);
  });

  it('appends starter prompt to matching CEO session composer without clobbering existing draft and ignores non-matching sessions/servers', async () => {
    const ws = makeWs();
    const { container } = render(
      <SessionControls
        ws={ws as any}
        serverId="srv-1"
        activeSession={makeSession({ name: 'deck_hq_brain', projectDir: '/repo', agentType: 'claude-code-sdk' })}
        quickData={makeQuickData() as any}
      />,
    );

    const editor = container.querySelector('[contenteditable="true"]') as HTMLElement;
    expect(editor).toBeTruthy();

    // Non-matching sessionName must NOT populate composer.
    act(() => {
      requestCeoPromptDraft({ serverId: 'srv-1', sessionName: 'deck_other_brain', prompt: 'WRONG SESSION' });
    });
    expect(readComposerElementText(editor)).toBe('');

    // Non-matching serverId must NOT populate composer.
    act(() => {
      requestCeoPromptDraft({ serverId: 'srv-2', sessionName: 'deck_hq_brain', prompt: 'WRONG SERVER' });
    });
    expect(readComposerElementText(editor)).toBe('');

    // Seed an existing draft, then trigger matching CEO starter prompt.
    editor.textContent = 'Existing owner note';
    act(() => {
      requestCeoPromptDraft({ serverId: 'srv-1', sessionName: 'deck_hq_brain', prompt: 'Summarize Q1 sales' });
    });

    await waitFor(() => {
      expect(readComposerElementText(editor)).toBe('Existing owner note\n\nSummarize Q1 sales');
    });
  });
});
