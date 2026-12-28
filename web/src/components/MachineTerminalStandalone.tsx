import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { MachineTerminalShell } from '@shared/machine-terminal.js';
import { getExpectedUserId } from '../api.js';
import { listControllableMachines, type MachineListItem } from '../api/machines.js';
import {
  canOpenMachineTerminal,
  resolveMachineTerminalDisabledReason,
} from '../controlled-node-terminal.js';
import { dismissHtmlSplashForDirectEntry } from '../html-splash.js';
import { isMobileDevice, subscribeDeviceLayoutChange } from '../mobile-device.js';
import { MachineTerminalSession } from './MachineTerminalPanel.js';

export interface MachineTerminalStandaloneProps {
  serverId: string;
  initialShell?: MachineTerminalShell;
  accountUserId?: string;
}

export function MachineTerminalStandalone({
  serverId,
  initialShell = 'default',
  accountUserId,
}: MachineTerminalStandaloneProps) {
  const { t } = useTranslation();
  const [machine, setMachine] = useState<MachineListItem | null>(null);
  const [shell, setShell] = useState<MachineTerminalShell>(initialShell);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isMobile, setIsMobile] = useState(() => isMobileDevice());
  const translateRef = useRef(t);
  translateRef.current = t;

  useLayoutEffect(() => {
    dismissHtmlSplashForDirectEntry();
  }, []);

  useEffect(() => subscribeDeviceLayoutChange(() => {
    setIsMobile(isMobileDevice());
  }), []);

  const loadMachine = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const machines = await listControllableMachines(
        accountUserId ? { accountUserId } : undefined,
      );
      const found = machines.find((m) => m.serverId === serverId) ?? null;
      const scopedMachine = found && accountUserId && !found.accountUserId
        ? { ...found, accountUserId }
        : found;
      if (!scopedMachine) {
        setMachine(null);
        setError(translateRef.current('machine_terminal.node_not_found', {
          defaultValue: 'Controlled node not found or inaccessible.',
        }));
      } else if (!canOpenMachineTerminal(scopedMachine)) {
        setMachine(scopedMachine);
        setError(resolveMachineTerminalDisabledReason(scopedMachine, translateRef.current));
      } else {
        setMachine(scopedMachine);
      }
    } catch (err) {
      setMachine(null);
      setError(err instanceof Error && err.message ? err.message : translateRef.current('machine_terminal.load_failed', {
        defaultValue: 'Failed to load controlled node information.',
      }));
    } finally {
      setLoading(false);
    }
  }, [accountUserId, serverId]);

  useEffect(() => {
    void loadMachine();
  }, [loadMachine]);

  useEffect(() => {
    const titlePrefix = machine?.displayName || serverId;
    document.title = `${titlePrefix} — ${t('machine_terminal.title', { defaultValue: 'Terminal' })}`;
  }, [machine?.displayName, serverId, t]);

  if (loading) {
    return (
      <div class="machine-terminal-standalone" data-testid="machine-terminal-standalone-loading">
        <div class="machine-terminal-standalone-state">
          {t('machine_terminal.status_connecting', { defaultValue: 'Connecting…' })}
        </div>
      </div>
    );
  }

  if (error || !machine) {
    return (
      <div class="machine-terminal-standalone" data-testid="machine-terminal-standalone-error">
        <div class="machine-terminal-standalone-state">
          <div class="machine-terminal-standalone-title">
            {machine?.displayName || serverId}
          </div>
          <div class="machine-terminal-standalone-error">
            {error ?? t('machine_terminal.node_not_found', {
              defaultValue: 'Controlled node not found or inaccessible.',
            })}
          </div>
          <div class="machine-terminal-standalone-actions">
            <button
              type="button"
              class="machine-terminal-tool-btn"
              onClick={() => { void loadMachine(); }}
            >
              {t('common.retry', { defaultValue: 'Retry' })}
            </button>
            <button
              type="button"
              class="machine-terminal-tool-btn"
              onClick={() => window.close()}
            >
              {t('common.close', { defaultValue: 'Close' })}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div class="machine-terminal-standalone" data-testid="machine-terminal-standalone">
      <div class="machine-terminal-standalone-header">
        <span class={`machine-terminal-node-dot${machine.online ? ' is-online' : ''}`} />
        <span class="machine-terminal-standalone-name">{machine.displayName}</span>
        <span class="machine-terminal-standalone-subtitle">
          {t('machine_terminal.title', { defaultValue: 'Terminal' })}
        </span>
      </div>
      <div class="machine-terminal-body">
        <MachineTerminalSession
          machine={machine}
          shell={shell}
          isActive={true}
          isMobile={isMobile}
          standalone={true}
          recoveryKey="standalone"
          authUserId={getExpectedUserId()}
          onShellChange={setShell}
        />
      </div>
    </div>
  );
}
