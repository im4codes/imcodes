/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { QR_AUTH_MODE, QR_AUTH_STATUS, SERVER_CLAIM_STATE } from '../../../shared/anonymous-qr-auth.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import { ApiError } from '../../src/api.js';

const { inspectQrAuthMock, confirmQrAuthMock } = vi.hoisted(() => ({
  inspectQrAuthMock: vi.fn(),
  confirmQrAuthMock: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../../src/api/qr-auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/api/qr-auth.js')>();
  return {
    ...actual,
    inspectQrAuth: (...args: unknown[]) => inspectQrAuthMock(...args),
    confirmQrAuth: (...args: unknown[]) => confirmQrAuthMock(...args),
  };
});

import { QrAuthConfirmModal } from '../../src/components/QrAuthConfirmModal.js';

describe('QrAuthConfirmModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('inspects unclaimed device with 10-digit nodeId, selects Desk + alias, and confirms atomically', async () => {
    inspectQrAuthMock.mockResolvedValue({
      ok: true,
      sessionId: '0123456789abcdef0123456789abcdef',
      mode: QR_AUTH_MODE.LOGIN_AND_CLAIM,
      status: QR_AUTH_STATUS.PENDING,
      expiresAt: Date.now() + 300_000,
      device: {
        serverId: 'srv_unclaimed',
        nodeId: '1234567890',
        nodeRole: NODE_ROLE.FULL,
        os: 'darwin',
        arch: 'arm64',
        name: 'Office Mac',
        claimState: SERVER_CLAIM_STATE.UNCLAIMED,
      },
      teams: [
        { id: 'team_1', name: 'Ops Desk', role: 'owner' },
        { id: 'team_2', name: 'Dev Desk', role: 'member' },
      ],
    });
    confirmQrAuthMock.mockResolvedValue({
      ok: true,
      claimed: true,
      serverId: 'srv_unclaimed',
      nodeId: '1234567890',
      teamId: 'team_1',
      mode: QR_AUTH_MODE.LOGIN_AND_CLAIM,
    });
    const onClose = vi.fn();
    const onConfirmed = vi.fn();

    render(
      <QrAuthConfirmModal
        sessionId="0123456789abcdef0123456789abcdef"
        qrSecret="AbCdEfGhIjKlMnOpQrStUvWx"
        onClose={onClose}
        onConfirmed={onConfirmed}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('qr-auth-confirm-device')).toBeTruthy());
    expect(screen.getByTestId('qr-auth-confirm-desc').textContent).toBe('qr_auth.confirm.desc_login_and_claim');
    expect(screen.getByTestId('qr-auth-confirm-node-id').textContent).toBe('123 456 7890');
    expect(screen.getByTestId('qr-auth-confirm-device').textContent).toContain('Office Mac');
    expect(screen.getByTestId('qr-auth-confirm-device').textContent).toContain('darwin / arm64');

    fireEvent.change(screen.getByTestId('qr-auth-team-select'), { target: { value: 'team_1' } });
    fireEvent.input(screen.getByTestId('qr-auth-device-label'), { target: { value: '  Lobby Mac Studio  ' } });
    fireEvent.click(screen.getByTestId('qr-auth-confirm-btn'));

    await waitFor(() => expect(screen.getByTestId('qr-auth-confirm-success')).toBeTruthy());
    expect(confirmQrAuthMock).toHaveBeenCalledWith({
      sessionId: '0123456789abcdef0123456789abcdef',
      qrSecret: 'AbCdEfGhIjKlMnOpQrStUvWx',
      teamId: 'team_1',
      deviceLabel: 'Lobby Mac Studio',
    });
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('qr-auth-confirm-node-id').textContent).toContain('123 456 7890');

    fireEvent.click(screen.getByTestId('qr-auth-confirm-done-btn'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('handles standalone browser login_and_claim without device/Desk fields', async () => {
    inspectQrAuthMock.mockResolvedValue({
      ok: true,
      sessionId: '0123456789abcdef0123456789abcdef',
      mode: QR_AUTH_MODE.LOGIN_AND_CLAIM,
      status: QR_AUTH_STATUS.PENDING,
      expiresAt: Date.now() + 300_000,
      device: null,
      teams: [{ id: 'team_1', name: 'Ops Desk', role: 'owner' }],
    });
    confirmQrAuthMock.mockResolvedValue({
      ok: true,
      claimed: false,
      serverId: null,
      nodeId: null,
      teamId: null,
      mode: QR_AUTH_MODE.LOGIN_AND_CLAIM,
    });

    render(
      <QrAuthConfirmModal
        sessionId="0123456789abcdef0123456789abcdef"
        qrSecret="AbCdEfGhIjKlMnOpQrStUvWx"
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('qr-auth-confirm-btn')).toBeTruthy());
    expect(screen.queryByTestId('qr-auth-team-select')).toBeNull();
    expect(screen.queryByTestId('qr-auth-device-label')).toBeNull();
    expect(screen.getByTestId('qr-auth-confirm-desc').textContent).toBe('qr_auth.confirm.desc_login_only');

    fireEvent.click(screen.getByTestId('qr-auth-confirm-btn'));
    await waitFor(() => expect(screen.getByTestId('qr-auth-confirm-success')).toBeTruthy());
    expect(confirmQrAuthMock).toHaveBeenCalledWith({
      sessionId: '0123456789abcdef0123456789abcdef',
      qrSecret: 'AbCdEfGhIjKlMnOpQrStUvWx',
    });
  });

  it('maps already-claimed, expired, and confirm race errors cleanly', async () => {
    inspectQrAuthMock.mockRejectedValueOnce(new ApiError(409, JSON.stringify({ error: 'device_already_claimed' })));
    const view = render(
      <QrAuthConfirmModal
        sessionId="0123456789abcdef0123456789abcdef"
        qrSecret="AbCdEfGhIjKlMnOpQrStUvWx"
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('qr-auth-confirm-error').textContent).toBe('qr_auth.confirm.error_already_claimed'));
    view.unmount();

    inspectQrAuthMock.mockResolvedValueOnce({
      ok: true,
      sessionId: '0123456789abcdef0123456789abcdef',
      mode: QR_AUTH_MODE.CLAIM_ONLY,
      status: QR_AUTH_STATUS.PENDING,
      expiresAt: Date.now() + 300_000,
      device: {
        serverId: 'srv_c1',
        nodeId: '9876543210',
        nodeRole: NODE_ROLE.CONTROLLED,
        os: 'win32',
        arch: 'x64',
        name: 'Win Box',
        claimState: SERVER_CLAIM_STATE.UNCLAIMED,
      },
      teams: [],
    });
    confirmQrAuthMock.mockRejectedValueOnce(new ApiError(410, JSON.stringify({ error: 'qr_session_expired' })));

    render(
      <QrAuthConfirmModal
        sessionId="0123456789abcdef0123456789abcdef"
        qrSecret="AbCdEfGhIjKlMnOpQrStUvWx"
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('qr-auth-confirm-btn')).toBeTruthy());
    expect(screen.getByTestId('qr-auth-confirm-desc').textContent).toBe('qr_auth.confirm.desc_claim_only');
    fireEvent.click(screen.getByTestId('qr-auth-confirm-btn'));
    await waitFor(() => expect(screen.getByTestId('qr-auth-confirm-error').textContent).toBe('qr_auth.confirm.error_expired'));
  });
});
