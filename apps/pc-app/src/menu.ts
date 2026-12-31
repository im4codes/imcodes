import type { BoundServerSummary } from './bind.js';
import {
  normalizePcAppLocale,
  tPcApp,
  type PcAppLocale,
  type PcAppMessageKey,
} from './i18n.js';
import type { SavedServer } from './servers.js';
import type { PcAppSpeechModelChoice, PcAppSpeechModelStatus } from './speech-models.js';
import type { PcAppInputDevice } from './voice-ipc.js';

export interface MenuItemOptionsLike {
  id?: string;
  label?: string;
  role?: string;
  type?: 'normal' | 'separator' | 'submenu' | 'checkbox' | 'radio';
  checked?: boolean;
  enabled?: boolean;
  accelerator?: string;
  click?: () => void;
  submenu?: MenuItemOptionsLike[];
}

export interface AppMenuOptions {
  platform: NodeJS.Platform;
  appName: string;
  locale?: PcAppLocale | string;
  servers: SavedServer[];
  activeOrigin: string | null;
  boundServer?: BoundServerSummary | null;
  speechModelStatus?: PcAppSpeechModelStatus;
  onSelectSpeechModel?: (model: PcAppSpeechModelChoice) => void;
  inputDevices?: PcAppInputDevice[];
  selectedInputDevice?: string;
  onSelectInputDevice?: (uid: string) => void;
  onRefreshInputDevices?: () => void;
  onOpenMicTest?: () => void;
  globalVoiceEnabled?: boolean;
  onToggleGlobalVoice?: (enabled: boolean) => void;
  statusTickerEnabled?: boolean;
  onToggleStatusTicker?: (enabled: boolean) => void;
  onSelectServer: (origin: string) => void;
  onAddServer: () => void;
  onSwitchServer?: () => void;
  onRemoveServer: (origin: string) => void;
  onReload: () => void;
  onForceReload: () => void;
  onToggleDevTools: () => void;
  onClearSession: () => void;
  onBindFallback: () => void;
  localNodeStatus?: {
    nodeId: string | null;
    identityServerOrigin: string | null;
    boundToDifferentServer: boolean;
    canInstallThisComputer: boolean;
    installing: boolean;
  } | null;
  onRebindLocalNode?: () => void;
  onOpenDocs: () => void;
  onOpenSettings?: () => void;
  onOpenLocalAutomation?: () => void;
  onStartScreenshot?: () => void;
  onStartRecording?: () => void;
  onStopRecording?: () => void;
  onTogglePauseRecording?: () => void;
  onAbortRecording?: () => void;
  recordingActive?: boolean;
  recordingPaused?: boolean;
  onCheckForUpdates?: () => void;
  settingsEnabled?: boolean;
}

function formatServerLabel(server: SavedServer): string {
  return server.label ? `${server.label} (${server.origin})` : server.origin;
}

function formatInputDeviceLabel(
  device: PcAppInputDevice,
  t: (key: PcAppMessageKey, vars?: Record<string, string | number>) => string,
): string {
  const tags: string[] = [];
  if (device.isDefault) tags.push(t('menu.voice.micTagDefault'));
  if (device.transport === 'bluetooth') tags.push(t('menu.voice.micTagBluetooth'));
  return tags.length > 0 ? `${device.name} (${tags.join(', ')})` : device.name;
}

/**
 * Build the native Electron application menu with the V1 server switcher,
 * edit/view shortcuts, Phase B bind fallback entry, and allowlisted docs link.
 */
export function buildAppMenuTemplate(options: AppMenuOptions): MenuItemOptionsLike[] {
  const {
    platform,
    appName,
    servers,
    activeOrigin,
    boundServer,
    onSelectServer,
    onAddServer,
    onSwitchServer,
    onRemoveServer,
    onReload,
    onForceReload,
    onToggleDevTools,
    onClearSession,
    onBindFallback,
    localNodeStatus,
    onRebindLocalNode,
    onOpenDocs,
    onOpenSettings,
    onOpenLocalAutomation,
    onStartScreenshot,
    onStartRecording,
    onStopRecording,
    onTogglePauseRecording,
    onAbortRecording,
    recordingActive,
    recordingPaused,
    onCheckForUpdates,
    settingsEnabled,
  } = options;

  const locale = normalizePcAppLocale(options.locale);
  const t = (key: PcAppMessageKey, vars?: Record<string, string | number>) => tPcApp(locale, key, vars);

  const serverItems: MenuItemOptionsLike[] = servers.length > 0
    ? servers.map((srv) => ({
        id: `server:${srv.origin}`,
        label: formatServerLabel(srv),
        type: 'radio',
        checked: srv.origin === activeOrigin,
        click: () => onSelectServer(srv.origin),
      }))
    : [
        {
          id: 'server:none',
          label: t('menu.server.none'),
          enabled: false,
        },
      ];

  const removeSubmenu: MenuItemOptionsLike[] = servers.map((srv) => ({
    id: `remove:${srv.origin}`,
    label: formatServerLabel(srv),
    click: () => onRemoveServer(srv.origin),
  }));

  const serverMenu: MenuItemOptionsLike = {
    label: t('menu.server.label'),
    submenu: [
      ...serverItems,
      { type: 'separator' },
      ...(onSwitchServer
        ? [{
            id: 'server:switch',
            label: t('menu.server.switch'),
            accelerator: 'CmdOrCtrl+Shift+S',
            click: onSwitchServer,
          } satisfies MenuItemOptionsLike]
        : []),
      {
        id: 'server:add',
        label: t('menu.server.add'),
        accelerator: 'CmdOrCtrl+Shift+N',
        click: onAddServer,
      },
      {
        id: 'server:remove-menu',
        label: t('menu.server.remove'),
        enabled: servers.length > 0,
        submenu: removeSubmenu,
      },
      { type: 'separator' },
      {
        id: 'server:bind-fallback',
        label: boundServer
          ? t('menu.server.rebind', {
              serverName: boundServer.serverName,
              workerUrl: boundServer.workerUrl,
            })
          : t('menu.server.bind'),
        enabled: Boolean(activeOrigin),
        click: onBindFallback,
      },
      {
        id: 'server:local-node-bind',
        label: localNodeStatus?.installing
          ? t('menu.server.localNodeInstalling')
          : localNodeStatus?.boundToDifferentServer
            ? t('menu.server.localNodeRebind', { origin: localNodeStatus.identityServerOrigin ?? '' })
            : localNodeStatus?.nodeId
              ? t('menu.server.localNodeBound', { nodeId: localNodeStatus.nodeId })
              : t('menu.server.localNodeBind'),
        enabled: Boolean(
          activeOrigin
          && !localNodeStatus?.installing
          && (localNodeStatus?.canInstallThisComputer ?? false)
          && onRebindLocalNode,
        ),
        click: () => onRebindLocalNode?.(),
      },
      ...(platform !== 'darwin'
        ? [
            {
              id: 'server:screenshot',
              label: t('menu.app.screenshot'),
              click: () => onStartScreenshot?.(),
            } satisfies MenuItemOptionsLike,
            {
              id: 'server:record-screen',
              label: recordingActive ? t('menu.app.recordStop') : t('menu.app.recordScreen'),
              click: () => (recordingActive ? onStopRecording?.() : onStartRecording?.()),
            } satisfies MenuItemOptionsLike,
            ...(recordingActive
              ? [
                  {
                    id: 'server:record-pause-resume',
                    label: recordingPaused ? t('menu.app.recordResume') : t('menu.app.recordPause'),
                    click: () => onTogglePauseRecording?.(),
                  } satisfies MenuItemOptionsLike,
                  {
                    id: 'server:record-cancel',
                    label: t('menu.app.recordCancel'),
                    click: () => onAbortRecording?.(),
                  } satisfies MenuItemOptionsLike,
                ]
              : []),
            {
              id: 'server:local-automation',
              label: t('menu.app.localAutomation'),
              enabled: settingsEnabled ?? Boolean(activeOrigin),
              click: () => onOpenLocalAutomation?.(),
            } satisfies MenuItemOptionsLike,
          ]
        : []),
      {
        id: 'server:clear-session',
        label: t('menu.server.clearSession'),
        enabled: Boolean(activeOrigin),
        click: onClearSession,
      },
    ],
  };

  const template: MenuItemOptionsLike[] = [];

  if (platform === 'darwin') {
    template.push({
      label: appName,
      submenu: [
        { role: 'about', label: t('menu.app.about', { appName }) },
        {
          id: 'app:check-for-updates',
          label: t('menu.app.checkForUpdates'),
          click: () => onCheckForUpdates?.(),
        },
        { type: 'separator' },
        {
          id: 'app:settings',
          label: t('menu.app.settings'),
          accelerator: 'CmdOrCtrl+,',
          enabled: settingsEnabled ?? Boolean(activeOrigin),
          click: () => onOpenSettings?.(),
        },
        {
          id: 'app:local-automation',
          label: t('menu.app.localAutomation'),
          enabled: settingsEnabled ?? Boolean(activeOrigin),
          click: () => onOpenLocalAutomation?.(),
        },
        {
          id: 'app:screenshot',
          label: t('menu.app.screenshot'),
          click: () => onStartScreenshot?.(),
        },
        {
          id: 'app:record-screen',
          label: recordingActive ? t('menu.app.recordStop') : t('menu.app.recordScreen'),
          click: () => (recordingActive ? onStopRecording?.() : onStartRecording?.()),
        },
        ...(recordingActive
          ? [
              {
                id: 'app:record-pause-resume',
                label: recordingPaused ? t('menu.app.recordResume') : t('menu.app.recordPause'),
                click: () => onTogglePauseRecording?.(),
              },
              {
                id: 'app:record-cancel',
                label: t('menu.app.recordCancel'),
                click: () => onAbortRecording?.(),
              },
            ]
          : []),
        { type: 'separator' },
        { role: 'services', label: t('menu.app.services') },
        { type: 'separator' },
        { role: 'hide', label: t('menu.app.hide', { appName }) },
        { role: 'hideOthers', label: t('menu.app.hideOthers') },
        { role: 'unhide', label: t('menu.app.showAll') },
        { type: 'separator' },
        { role: 'quit', label: t('menu.app.quit', { appName }) },
      ],
    });
  }

  const speechStatus = options.speechModelStatus;
  const localAsrSupported = Boolean(speechStatus && (speechStatus.localAsrSupported ?? speechStatus.mlxSupported));
  const activeSelectedModel: PcAppSpeechModelChoice = (() => {
    if (!speechStatus || !localAsrSupported) return 'system';
    const sel = speechStatus.selectedModel;
    if (sel === 'system') return 'system';
    const variantState = speechStatus.models ? speechStatus.models[sel]?.state : speechStatus.state;
    return variantState === 'ready' ? sel : 'system';
  })();

  const formatDownloadPercent = (raw: unknown): string => {
    const num = Number(raw);
    const clamped = Number.isFinite(num) ? Math.max(0, Math.min(1, num)) : 0;
    return (clamped * 100).toFixed(3);
  };

  const formatMlxModelItem = (
    choice: Exclude<PcAppSpeechModelChoice, 'system'>,
    baseLabel: string,
  ): { label: string; enabled: boolean; checked: boolean } => {
    if (!speechStatus) {
      return { label: baseLabel, enabled: true, checked: false };
    }
    const vStatus = speechStatus.models?.[choice];
    const effectiveState = !localAsrSupported
      ? 'unsupported'
      : vStatus
        ? vStatus.state
        : speechStatus.selectedModel === choice
          ? speechStatus.state
          : 'idle';

    switch (effectiveState) {
      case 'unsupported':
        return {
          label: t('menu.voice.modelUnsupported', { label: baseLabel }),
          enabled: false,
          checked: false,
        };
      case 'downloading':
        return {
          label: t('menu.voice.modelDownloading', {
            label: baseLabel,
            progress: formatDownloadPercent(vStatus?.progress ?? speechStatus.progress),
          }),
          enabled: false,
          checked: false,
        };
      case 'ready':
        return {
          label: t('menu.voice.modelReady', { label: baseLabel }),
          enabled: true,
          checked: activeSelectedModel === choice,
        };
      case 'failed':
        return {
          label: t('menu.voice.modelFailed', { label: baseLabel }),
          enabled: true,
          checked: false,
        };
      case 'idle':
      default:
        return {
          label: t('menu.voice.modelNotDownloaded', { label: baseLabel }),
          enabled: true,
          checked: false,
        };
    }
  };

  const qwen06bItem = formatMlxModelItem(
    'qwen3-0.6b',
    platform === 'win32' ? t('menu.voice.win.qwen06b') : t('menu.voice.qwen06b'),
  );
  const qwen17bItem = formatMlxModelItem(
    'qwen3-1.7b',
    platform === 'win32' ? t('menu.voice.win.qwen17b') : t('menu.voice.qwen17b'),
  );

  const speechStatusLabel = (() => {
    if (!speechStatus) {
      return t('menu.voice.statusIdle');
    }
    const downloadingChoice = speechStatus.downloadingModel ?? null;
    const downloadingEntry = downloadingChoice ? speechStatus.models?.[downloadingChoice] : undefined;
    if (speechStatus.state === 'downloading' || downloadingEntry?.state === 'downloading') {
      const rawProgress = downloadingEntry?.state === 'downloading'
        ? downloadingEntry.progress
        : speechStatus.progress;
      return t('menu.voice.statusDownloading', {
        progress: formatDownloadPercent(rawProgress),
      });
    }
    if (speechStatus.state === 'failed') {
      return t('menu.voice.statusFailed');
    }
    switch (speechStatus.state) {
      case 'ready':
        if (activeSelectedModel === 'system') {
          return t('menu.voice.statusIdle');
        }
        if (speechStatus.executionProvider === 'directml' && speechStatus.gpuName) {
          return t('menu.voice.statusReadyDirectml', { gpu: speechStatus.gpuName });
        }
        if (speechStatus.executionProvider === 'cpu') {
          return t('menu.voice.statusReadyCpu');
        }
        return t('menu.voice.statusReady');
      case 'unsupported':
        return t('menu.voice.statusUnsupported');
      case 'idle':
      default:
        return t('menu.voice.statusIdle');
    }
  })();

  const voiceMenu: MenuItemOptionsLike | null = (platform === 'darwin' || platform === 'win32')
    ? {
        id: 'voice:menu',
        label: t('menu.voice.label'),
        submenu: [
          {
            id: 'voice:model-system',
            label: t('menu.voice.system'),
            type: 'radio',
            checked: activeSelectedModel === 'system',
            click: () => options.onSelectSpeechModel?.('system'),
          },
          {
            id: 'voice:model-qwen3-0.6b',
            label: qwen06bItem.label,
            type: 'radio',
            enabled: qwen06bItem.enabled,
            checked: qwen06bItem.checked,
            click: () => options.onSelectSpeechModel?.('qwen3-0.6b'),
          },
          {
            id: 'voice:model-qwen3-1.7b',
            label: qwen17bItem.label,
            type: 'radio',
            enabled: qwen17bItem.enabled,
            checked: qwen17bItem.checked,
            click: () => options.onSelectSpeechModel?.('qwen3-1.7b'),
          },
          { type: 'separator' },
          {
            id: 'voice:status',
            label: speechStatusLabel,
            enabled: false,
          },
          { type: 'separator' },
          {
            id: 'voice:mic-menu',
            label: t('menu.voice.micLabel'),
            submenu: [
              {
                id: 'voice:mic-auto',
                label: t('menu.voice.micAuto'),
                type: 'radio',
                checked: (options.selectedInputDevice ?? 'auto') === 'auto',
                click: () => options.onSelectInputDevice?.('auto'),
              },
              ...((options.inputDevices ?? []).length > 0
                ? [
                    { type: 'separator' } satisfies MenuItemOptionsLike,
                    ...(options.inputDevices ?? []).map((dev) => ({
                      id: `voice:mic:${dev.uid}`,
                      label: formatInputDeviceLabel(dev, t),
                      type: 'radio' as const,
                      checked: options.selectedInputDevice === dev.uid,
                      click: () => options.onSelectInputDevice?.(dev.uid),
                    })),
                  ]
                : []),
              { type: 'separator' },
              {
                id: 'voice:mic-refresh',
                label: t('menu.voice.micRefresh'),
                click: () => options.onRefreshInputDevices?.(),
              },
            ],
          },
          { type: 'separator' },
          {
            id: 'voice:global-input',
            label: t('menu.voice.globalInput'),
            type: 'checkbox',
            checked: options.globalVoiceEnabled ?? true,
            click: () => options.onToggleGlobalVoice?.(!(options.globalVoiceEnabled ?? true)),
          },
          { type: 'separator' },
          {
            id: 'voice:mic-test',
            label: t('menu.voice.micTest'),
            click: () => options.onOpenMicTest?.(),
          },
        ],
      }
    : null;

  const automationMenu: MenuItemOptionsLike = {
    id: 'automation:menu',
    label: t('menu.automation.label'),
    submenu: [
      {
        id: 'automation:local-automation',
        label: t('menu.app.localAutomation'),
        enabled: settingsEnabled ?? Boolean(activeOrigin),
        click: () => onOpenLocalAutomation?.(),
      },
    ],
  };

  template.push(
    {
      label: t('menu.edit.label'),
      submenu: [
        { role: 'undo', label: t('menu.edit.undo') },
        { role: 'redo', label: t('menu.edit.redo') },
        { type: 'separator' },
        { role: 'cut', label: t('menu.edit.cut') },
        { role: 'copy', label: t('menu.edit.copy') },
        { role: 'paste', label: t('menu.edit.paste') },
        { role: 'selectAll', label: t('menu.edit.selectAll') },
      ],
    },
    {
      label: t('menu.view.label'),
      submenu: [
        { id: 'view:reload', label: t('menu.view.reload'), accelerator: 'CmdOrCtrl+R', click: onReload },
        { id: 'view:force-reload', label: t('menu.view.forceReload'), accelerator: 'CmdOrCtrl+Shift+R', click: onForceReload },
        { id: 'view:devtools', label: t('menu.view.devTools'), accelerator: 'Alt+CmdOrCtrl+I', click: onToggleDevTools },
        { type: 'separator' },
        { role: 'resetZoom', label: t('menu.view.resetZoom') },
        { role: 'zoomIn', label: t('menu.view.zoomIn') },
        { role: 'zoomOut', label: t('menu.view.zoomOut') },
        { type: 'separator' },
        { role: 'togglefullscreen', label: t('menu.view.toggleFullScreen') },
        ...(platform === 'darwin' || platform === 'win32'
          ? [
              { type: 'separator' } satisfies MenuItemOptionsLike,
              {
                id: 'view:status-ticker',
                label: platform === 'darwin'
                  ? t('menu.view.statusTickerMac')
                  : t('menu.view.statusTickerWin'),
                type: 'checkbox' as const,
                checked: options.statusTickerEnabled ?? true,
                click: () => options.onToggleStatusTicker?.(!(options.statusTickerEnabled ?? true)),
              } satisfies MenuItemOptionsLike,
            ]
          : []),
      ],
    },
    serverMenu,
    ...(voiceMenu ? [voiceMenu] : []),
    automationMenu,
    {
      label: t('menu.window.label'),
      submenu: platform === 'darwin'
        ? [
            { role: 'minimize', label: t('menu.window.minimize') },
            { role: 'zoom', label: t('menu.window.zoom') },
            { type: 'separator' },
            { role: 'front', label: t('menu.window.front') },
          ]
        : [
            { role: 'minimize', label: t('menu.window.minimize') },
            { role: 'close', label: t('menu.window.close') },
          ],
    },
    {
      label: t('menu.help.label'),
      submenu: [
        {
          id: 'help:docs',
          label: t('menu.help.docs'),
          click: onOpenDocs,
        },
        ...(platform !== 'darwin'
          ? [
              { type: 'separator' } satisfies MenuItemOptionsLike,
              {
                id: 'app:check-for-updates',
                label: t('menu.app.checkForUpdates'),
                click: () => onCheckForUpdates?.(),
              } satisfies MenuItemOptionsLike,
            ]
          : []),
      ],
    },
  );

  return template;
}

export interface PcAppBeforeInputEventInput {
  type: string;
  key: string;
  code?: string;
  control?: boolean;
  meta?: boolean;
  alt?: boolean;
  shift?: boolean;
  isComposing?: boolean;
  isAutoRepeat?: boolean;
  modifiers?: string[];
}

export interface MatchPcAppMenuShortcutOptions {
  altGraphActive?: boolean;
}

export interface AltGraphStateTracker {
  isAltGraphActive(): boolean;
  handleInput(input: PcAppBeforeInputEventInput): boolean;
  reset(): void;
}

/**
 * Track per-window AltGraph latch state across `before-input-event` so neither menu
 * shortcuts nor foreground Global Voice keys fire while AltGraph is held down.
 */
export function createAltGraphStateTracker(): AltGraphStateTracker {
  let altGraphDown = false;
  let sawAltOnDown = false;
  return {
    isAltGraphActive: () => altGraphDown,
    handleInput: (input) => {
      if (input.type === 'keyDown' && (input.key === 'AltGraph' || hasAltGraphModifier(input.modifiers))) {
        altGraphDown = true;
        sawAltOnDown = Boolean(input.alt);
        return input.key === 'AltGraph';
      }
      if (
        input.type === 'keyUp'
        && (
          input.key === 'AltGraph'
          || input.code === 'AltRight'
          || input.key === 'Alt'
          || input.code === 'AltLeft'
          || (sawAltOnDown && !input.alt)
        )
      ) {
        altGraphDown = false;
        sawAltOnDown = false;
        return input.key === 'AltGraph' || input.code === 'AltRight' || !input.alt;
      }
      return false;
    },
    reset: () => {
      altGraphDown = false;
      sawAltOnDown = false;
    },
  };
}

export type PcAppShortcutAction =
  | 'switch-server'
  | 'add-server'
  | 'open-settings'
  | 'reload'
  | 'force-reload'
  | 'toggle-devtools';

function hasAltGraphModifier(modifiers?: readonly string[]): boolean {
  if (!Array.isArray(modifiers)) return false;
  for (const mod of modifiers) {
    if (typeof mod !== 'string') continue;
    const norm = mod.trim().toLowerCase();
    if (norm === 'altgr' || norm === 'altgraph') return true;
  }
  return false;
}

/**
 * Match the PC App's native menu accelerators from Chromium `before-input-event`
 * inputs so app-level shortcuts win before terminal views (e.g. xterm) can intercept them.
 */
export function matchPcAppMenuShortcut(
  input: PcAppBeforeInputEventInput,
  platform: NodeJS.Platform,
  options?: MatchPcAppMenuShortcutOptions,
): PcAppShortcutAction | null {
  if (input.type !== 'keyDown') return null;
  if (input.isComposing || input.key === 'Process' || input.key === 'AltGraph') return null;
  if (hasAltGraphModifier(input.modifiers)) return null;

  const isMac = platform === 'darwin';
  if (!isMac && options?.altGraphActive) return null;

  const hasCmdOrCtrl = isMac
    ? (Boolean(input.meta) && !input.control)
    : (Boolean(input.control) && !input.meta);
  if (!hasCmdOrCtrl) return null;

  const alt = Boolean(input.alt);
  const shift = Boolean(input.shift);
  const keyLower = typeof input.key === 'string' ? input.key.toLowerCase() : '';
  const code = typeof input.code === 'string' ? input.code : '';

  if (!alt && shift && (keyLower === 's' || code === 'KeyS')) {
    return 'switch-server';
  }
  if (!alt && shift && (keyLower === 'n' || code === 'KeyN')) {
    return 'add-server';
  }
  if (!alt && !shift && (input.key === ',' || code === 'Comma')) {
    return 'open-settings';
  }
  if (!alt && shift && (keyLower === 'r' || code === 'KeyR')) {
    return 'force-reload';
  }
  if (!alt && !shift && (keyLower === 'r' || code === 'KeyR')) {
    return 'reload';
  }
  // On macOS, Option+Cmd+I reports a dead/accented key ('ˆ') with physical code 'KeyI'.
  // On Windows/Linux, AltGr layouts report synthetic Ctrl+Alt + KeyI with a composed symbol,
  // so non-macOS must require the actual 'i'/'I' key and reject AltGraph input.
  if (alt && !shift && (isMac ? (keyLower === 'i' || code === 'KeyI') : keyLower === 'i')) {
    return 'toggle-devtools';
  }
  return null;
}
