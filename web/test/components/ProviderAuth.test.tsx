/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { PROVIDER_AUTH_MSG, PROVIDER_AUTH_STATUS } from '@shared/provider-auth.js';
import { PROVIDER_ERROR_CODES } from '@shared/provider-error-codes.js';

if (!HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = vi.fn();
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../../src/components/FileBrowser.js', () => ({
  FileBrowser: () => null,
}));

vi.mock('../../src/hooks/useTransportModels.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/hooks/useTransportModels.js')>();
  return {
    ...actual,
    useTransportModels: vi.fn(() => ({
      models: [],
      defaultModel: undefined,
      isAuthenticated: false,
      loading: false,
      error: 'TRAE CLI authentication failed',
      hasLiveCatalog: false,
      refresh: vi.fn(),
    })),
  };
});

vi.mock('../../src/hooks/useAgentAvailability.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/hooks/useAgentAvailability.js')>();
  return {
    ...actual,
    useAgentAvailability: vi.fn(() => ({
      availability: { 'trae-cli': { installed: true }, 'codebuddy-cn': { installed: true } },
      installStates: {},
      installAgent: vi.fn(),
    })),
  };
});

vi.mock('../../src/hooks/useCcPresets.js', () => ({
  useCcPresets: vi.fn(() => ({ presets: [] })),
}));

import { ProviderAuthModal } from '../../src/components/ProviderAuthModal.js';
import { ChatView } from '../../src/components/ChatView.js';
import { QuickSdkModelMenu } from '../../src/components/QuickSdkModelMenu.js';
import { NewSessionDialog } from '../../src/components/NewSessionDialog.js';
import { WsClient, type ServerMessage } from '../../src/ws-client.js';
import type { TimelineEvent } from '../../src/ws-client.js';

function makeChatEvent(overrides: Partial<TimelineEvent> & { type: string; payload: Record<string, unknown> }): TimelineEvent {
  return {
    eventId: `evt-${Math.random().toString(36).slice(2)}`,
    sessionId: 'deck_app_brain',
    ts: Date.now(),
    seq: 1,
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    ...overrides,
  } as TimelineEvent;
}

describe('ProviderAuthModal, ChatView sign-in, QuickSdkModelMenu sign-in, and WsClient auth commands', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('renders SVG QR + https link from authUrl, submits verification code, cancels, and retries cleanly', () => {
    const onSubmitCode = vi.fn();
    const onCancel = vi.fn();
    const onRetry = vi.fn();
    const onClose = vi.fn();

    const { rerender } = render(
      <ProviderAuthModal
        state={{
          type: PROVIDER_AUTH_MSG.STATE,
          flowId: 'flow_trae_1',
          agentId: 'trae-cli',
          status: PROVIDER_AUTH_STATUS.AWAITING_USER,
          authUrl: 'https://console.enterprise.trae.cn/authorization?state=abc',
          userCode: 'ABCD-5678',
          needsCodeInput: true,
          sessionName: 'deck_app_brain',
          updatedAt: 1_700_000_000_000,
        }}
        onSubmitCode={onSubmitCode}
        onCancel={onCancel}
        onRetry={onRetry}
        onClose={onClose}
      />,
    );

    expect(screen.getByTestId('provider-auth-qr-svg')).toBeTruthy();
    expect(screen.getByTestId('provider-auth-user-code').textContent).toContain('ABCD-5678');
    const link = screen.getByTestId('provider-auth-open-link') as HTMLAnchorElement;
    expect(link.href).toBe('https://console.enterprise.trae.cn/authorization?state=abc');
    expect(link.target).toBe('_blank');

    const input = screen.getByTestId('provider-auth-code-input') as HTMLInputElement;
    fireEvent.input(input, { target: { value: '  auth_code_123  ' } });
    fireEvent.submit(screen.getByTestId('provider-auth-code-form'));
    expect(onSubmitCode).toHaveBeenCalledWith('flow_trae_1', 'auth_code_123');

    fireEvent.click(screen.getByTestId('provider-auth-cancel-btn'));
    expect(onCancel).toHaveBeenCalledWith('flow_trae_1', 'trae-cli');

    // PNG QR image renders directly for doubao-cli when qrImageDataUrl is valid
    const pngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    rerender(
      <ProviderAuthModal
        state={{
          type: PROVIDER_AUTH_MSG.STATE,
          flowId: 'flow_doubao_1',
          agentId: 'doubao-cli',
          status: PROVIDER_AUTH_STATUS.AWAITING_USER,
          qrImageDataUrl: pngDataUrl,
          updatedAt: 1_700_000_000_100,
        }}
        onSubmitCode={onSubmitCode}
        onCancel={onCancel}
        onRetry={onRetry}
        onClose={onClose}
      />,
    );
    const img = screen.getByTestId('provider-auth-qr-img') as HTMLImageElement;
    expect(img.src).toBe(pngDataUrl);

    // Failed state hides QR and shows Retry + error
    rerender(
      <ProviderAuthModal
        state={{
          type: PROVIDER_AUTH_MSG.STATE,
          flowId: 'flow_doubao_1',
          agentId: 'doubao-cli',
          status: PROVIDER_AUTH_STATUS.FAILED,
          error: 'Doubao login exited with code 1',
          updatedAt: 1_700_000_000_200,
        }}
        onSubmitCode={onSubmitCode}
        onCancel={onCancel}
        onRetry={onRetry}
        onClose={onClose}
      />,
    );
    expect(screen.queryByTestId('provider-auth-qr-box')).toBeNull();
    expect(screen.getByTestId('provider-auth-error').textContent).toContain('Doubao login exited with code 1');
    fireEvent.click(screen.getByTestId('provider-auth-retry-btn'));
    expect(onRetry).toHaveBeenCalledWith('doubao-cli', undefined);

    // Succeeded state shows success notice & Done button
    rerender(
      <ProviderAuthModal
        state={{
          type: PROVIDER_AUTH_MSG.STATE,
          flowId: 'flow_doubao_1',
          agentId: 'doubao-cli',
          status: PROVIDER_AUTH_STATUS.SUCCEEDED,
          updatedAt: 1_700_000_000_300,
        }}
        onSubmitCode={onSubmitCode}
        onCancel={onCancel}
        onRetry={onRetry}
        onClose={onClose}
      />,
    );
    expect(screen.getByTestId('provider-auth-success')).toBeTruthy();
    fireEvent.click(screen.getByTestId('provider-auth-done-btn'));
    expect(onClose).toHaveBeenCalled();
  });

  it('rejects unsafe javascript: URLs and malformed data URLs inside ProviderAuthModal', () => {
    render(
      <ProviderAuthModal
        state={{
          type: PROVIDER_AUTH_MSG.STATE,
          flowId: 'flow_bad',
          agentId: 'codebuddy-cn',
          status: PROVIDER_AUTH_STATUS.AWAITING_USER,
          authUrl: 'javascript:alert(1)',
          qrImageDataUrl: 'data:text/html,<script>alert(1)</script>',
          updatedAt: 1_700_000_000_000,
        }}
        onSubmitCode={vi.fn()}
        onCancel={vi.fn()}
        onRetry={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('provider-auth-open-link')).toBeNull();
    expect(screen.queryByTestId('provider-auth-qr-img')).toBeNull();
    expect(screen.queryByTestId('provider-auth-qr-svg')).toBeNull();
  });

  it('shows Sign-in button in ChatView on AUTH_FAILED for owner sessions only', () => {
    const startProviderAuth = vi.fn(() => true);
    const fakeWs = { startProviderAuth, onMessage: () => () => {} } as unknown as WsClient;

    const events = [makeChatEvent({
      type: 'assistant.text',
      payload: {
        text: '⚠️ Error: CodeBuddy China authentication is required.',
        streaming: false,
        providerErrorCode: PROVIDER_ERROR_CODES.AUTH_FAILED,
        providerId: 'codebuddy-cn',
      },
    })];

    const { rerender } = render(
      <ChatView
        events={events}
        loading={false}
        ws={fakeWs}
        serverId="srv-1"
        sessionId="deck_app_brain"
        agentType="codebuddy-cn"
      />,
    );
    const btn = screen.getByTestId('chat-auth-signin-btn');
    fireEvent.click(btn);
    expect(startProviderAuth).toHaveBeenCalledWith('codebuddy-cn', 'deck_app_brain', 'manual');

    // Read-only shared sessions must not show Sign-in action
    rerender(
      <ChatView
        events={events}
        loading={false}
        ws={fakeWs}
        serverId="srv-1"
        sessionId="deck_app_brain"
        agentType="codebuddy-cn"
        readOnlyFiles
      />,
    );
    expect(screen.queryByTestId('chat-auth-signin-btn')).toBeNull();
  });

  it('shows Sign-in button in QuickSdkModelMenu when previewed auto-login SDK is unauthenticated or errored', async () => {
    const startProviderAuth = vi.fn(() => true);
    const fakeWs = {
      connected: true,
      startProviderAuth,
      onMessage: (_cb: (msg: ServerMessage) => void) => () => {},
      detectAgents: vi.fn(),
      ccPresetsList: vi.fn(),
      send: vi.fn(),
    } as unknown as WsClient;

    render(
      <QuickSdkModelMenu
        ws={fakeWs}
        activeSession={{ name: 'deck_app_brain', project: 'app', role: 'brain', state: 'idle', agentType: 'codex-sdk' } as never}
        serverId="srv-1"
        modelOpen
        splitAllowed
        currentSdk="codex-sdk"
        currentModel="gpt-5.4"
        sameSdkItems={[{ id: 'gpt-5.4' }]}
        onSelectSameSdkModel={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const sdkBtn = document.querySelector('[data-sdk-id="trae-cli"]') as HTMLButtonElement;
    expect(sdkBtn).toBeTruthy();
    fireEvent.click(sdkBtn);

    await waitFor(() => {
      expect(screen.getByTestId('quick-sdk-signin-btn')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('quick-sdk-signin-btn'));
    expect(startProviderAuth).toHaveBeenCalledWith('trae-cli', 'deck_app_brain', 'manual');
  });

  it('sends canonical provider.auth.* frames from WsClient helpers', () => {
    const client = new WsClient('https://app.example.com', 'srv-1');
    const sendSpy = vi.spyOn(client, 'send').mockImplementation(() => {});
    (client as unknown as { _connected: boolean; ws: { readyState: number } })._connected = true;
    (client as unknown as { ws: { readyState: number } }).ws = { readyState: WebSocket.OPEN };

    expect(client.startProviderAuth('qoder-sdk', 'deck_q_1', 'manual')).toBe(true);
    expect(client.submitProviderAuthCode('flow_1', 'code-xyz')).toBe(true);
    expect(client.cancelProviderAuth({ flowId: 'flow_1', agentId: 'qoder-sdk' })).toBe(true);

    expect(sendSpy.mock.calls.map(([arg]) => arg)).toEqual([
      { type: PROVIDER_AUTH_MSG.START, agentId: 'qoder-sdk', sessionName: 'deck_q_1', trigger: 'manual' },
      { type: PROVIDER_AUTH_MSG.SUBMIT_CODE, flowId: 'flow_1', input: 'code-xyz' },
      { type: PROVIDER_AUTH_MSG.CANCEL, flowId: 'flow_1', agentId: 'qoder-sdk' },
    ]);
  });

  it('shows Sign-in CTA on same-SDK QuickSdkModelMenu with static fallback models when sameSdkIsAuthenticated is false', () => {
    const startProviderAuth = vi.fn(() => true);
    const fakeWs = {
      connected: true,
      startProviderAuth,
      onMessage: (_cb: (msg: ServerMessage) => void) => () => {},
      detectAgents: vi.fn(),
      ccPresetsList: vi.fn(),
      send: vi.fn(),
    } as unknown as WsClient;

    render(
      <QuickSdkModelMenu
        ws={fakeWs}
        activeSession={{ name: 'deck_cb_brain', project: 'cb', role: 'brain', state: 'idle', agentType: 'codebuddy-cn' } as never}
        serverId="srv-1"
        modelOpen
        splitAllowed
        currentSdk="codebuddy-cn"
        currentModel="glm-4.7"
        sameSdkItems={[{ id: 'glm-4.7' }, { id: 'deepseek-v3.2' }]}
        sameSdkIsAuthenticated={false}
        onSelectSameSdkModel={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const signInBtn = screen.getByTestId('quick-sdk-signin-btn');
    fireEvent.click(signInBtn);
    expect(startProviderAuth).toHaveBeenCalledWith('codebuddy-cn', 'deck_cb_brain', 'manual');
  });

  it('shows pre-Start Sign-in CTA in NewSessionDialog when selected auto-login provider is unauthenticated', async () => {
    const startProviderAuth = vi.fn(() => true);
    const fakeWs = {
      connected: true,
      startProviderAuth,
      onMessage: () => () => {},
      detectAgents: vi.fn(),
      ccPresetsList: vi.fn(),
      fsListDir: vi.fn(),
      requestSessionList: vi.fn(),
      send: vi.fn(),
    } as unknown as WsClient;

    render(
      <NewSessionDialog
        ws={fakeWs}
        serverId="srv-1"
        onClose={vi.fn()}
        onSessionStarted={vi.fn()}
      />,
    );

    const cbChoice = document.querySelector('[data-agent-type="codebuddy-cn"]') as HTMLButtonElement | null;
    expect(cbChoice).toBeTruthy();
    fireEvent.click(cbChoice!);

    await waitFor(() => {
      expect(screen.getByTestId('new-session-prestart-signin-btn')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('new-session-prestart-signin-btn'));
    expect(startProviderAuth).toHaveBeenCalledWith('codebuddy-cn', undefined, 'manual');
  });
});
