/**
 * @vitest-environment jsdom
 */
import { h } from 'preact';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api.js';

const deployMock = vi.hoisted(() => ({
  deployMiniAppToTargetServer: vi.fn(),
}));

vi.mock('../src/api/mini-apps.js', async (orig) => {
  const actual = await orig<typeof import('../src/api/mini-apps.js')>();
  return {
    ...actual,
    deployMiniAppToTargetServer: deployMock.deployMiniAppToTargetServer,
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) => {
      if (key === 'miniApps.deploy.deployedSuccess' && params) return `Deployed to ${params.server}${params.port}.`;
      if (key === 'miniApps.deploy.updatedSuccess' && params) return `Updated on ${params.server}${params.port}.`;
      return key;
    },
  }),
}));

import { MiniAppDeployPanel } from '../src/components/mini-apps/MiniAppDeployPanel.js';

describe('MiniAppDeployPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('shows empty state when no other online servers exist', () => {
    const { getByTestId } = render(h(MiniAppDeployPanel, {
      open: true,
      sourceServerId: 'srv-1',
      appId: 'notes-app',
      availableServers: [
        { id: 'srv-1', name: 'Current Host', online: true },
        { id: 'srv-2', name: 'Offline Box', online: false },
      ],
      formatError: (code) => code,
    }));

    fireEvent.click(getByTestId('ma-deploy-toggle'));
    expect(getByTestId('ma-deploy-no-servers')).toBeTruthy();
  });

  it('deploys to selected online target server and surfaces controlled_node_denied errors', async () => {
    deployMock.deployMiniAppToTargetServer.mockResolvedValueOnce({
      appId: 'notes-app',
      upgraded: false,
      runtime: { state: 'healthy', port: 18422 },
      manifest: { port: 18422 },
    });

    const { getByTestId } = render(h(MiniAppDeployPanel, {
      open: true,
      sourceServerId: 'srv-1',
      appId: 'notes-app',
      availableServers: [
        { id: 'srv-1', name: 'Current Host', online: true },
        { id: 'srv-2', name: 'Office Mini-PC', online: true },
        { id: 'srv-3', name: 'Offline Box', online: false },
      ],
      formatError: (code) => `err:${code}`,
    }));

    fireEvent.click(getByTestId('ma-deploy-toggle'));
    const select = getByTestId('ma-deploy-target-select') as HTMLSelectElement;
    expect(select.options.length).toBe(1);
    expect(select.options[0]!.value).toBe('srv-2');

    fireEvent.click(getByTestId('ma-deploy-submit'));
    await waitFor(() => {
      expect(deployMock.deployMiniAppToTargetServer).toHaveBeenCalledWith(
        'srv-1',
        'notes-app',
        'srv-2',
        expect.objectContaining({
          preserveData: true,
          autoStart: true,
          pinned: true,
          startImmediately: true,
        }),
      );
    });
    expect(getByTestId('ma-deploy-success').textContent).toContain('Office Mini-PC:18422');

    deployMock.deployMiniAppToTargetServer.mockRejectedValueOnce(new ApiError(403, '{"error":"controlled_node_denied"}'));
    fireEvent.click(getByTestId('ma-deploy-submit'));
    await waitFor(() => {
      expect(getByTestId('ma-deploy-error').textContent).toBe('err:controlled_node_denied');
    });
  });

  it('excludes unknown-online servers and warns when bookmark sync is pending', async () => {
    deployMock.deployMiniAppToTargetServer.mockResolvedValueOnce({
      appId: 'notes-app',
      upgraded: true,
      bookmarkSynced: false,
      bookmarkSyncError: 'server_busy',
      runtime: { state: 'healthy', port: 18429 },
      manifest: { port: 18429 },
    });

    const { getByTestId } = render(h(MiniAppDeployPanel, {
      open: true,
      sourceServerId: 'srv-1',
      appId: 'notes-app',
      availableServers: [
        { id: 'srv-1', name: 'Current Host', online: true },
        { id: 'srv-unknown', name: 'Unknown Status' },
        { id: 'srv-offline', name: 'Offline Box', online: false },
        { id: 'srv-ok', name: 'Office Mini-PC', online: true },
      ],
      formatError: (code) => `err:${code}`,
    }));

    fireEvent.click(getByTestId('ma-deploy-toggle'));
    const select = getByTestId('ma-deploy-target-select') as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['srv-ok']);

    fireEvent.click(getByTestId('ma-deploy-submit'));
    await waitFor(() => {
      expect(getByTestId('ma-deploy-bookmark-pending')).toBeTruthy();
    });
    expect(getByTestId('ma-deploy-bookmark-pending').className).toContain('is-warn');
  });
});
