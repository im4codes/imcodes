import './lib/ensure-random-uuid.js';
import { render } from 'preact';
import { marked } from 'marked';
import { App } from './app.js';
import { GlobalInlineVoiceController } from './components/GlobalInlineVoiceController.js';
import { applyNativePlatformClasses, NATIVE_HOST_EVENT } from './native-platform.js';
import { initGlobalFontScale } from './global-font.js';
import { initAppTheme } from './theme.js';
import { applyUiScale, initUiScale, readUiScale } from './ui-scale.js';
import { installGlobalZoomedInputCaretFix } from './zoom-caret.js';
import { installGlobalKeyboardAvoidance } from './global-keyboard-avoidance.js';
import { installBrowserMemoryWatchdog } from './desktop-memory-budget.js';
import { compactPendingSettledStorageOnStartup } from './local-storage-quota.js';
import {
  isRemoteDesktopWallWindow,
  readRemoteDesktopWindowServerId,
  resolveRemoteDesktopAppEntry,
} from './remote-desktop-window.js';
import {
  isCloudDocsStandaloneWindow,
  readCloudDocsWindowParams,
} from './cloud-docs-window.js';
import { readMachineTerminalWindowParams } from './machine-terminal-window.js';
import { hydrateStandaloneAuthFromStorage } from './standalone-auth.js';
import { ensureRemoteDesktopAppManifestLink, installPwaInstallCapture } from './pwa-install.js';
import './styles.css';
import './styles-light.css';
import 'katex/dist/katex.min.css';
import './components/global-task-mode-brief.css';
import { initialLocaleReady } from './i18n/index.js';
import { dismissHtmlSplashForDirectEntry } from './html-splash.js';
import { REMOTE_DESKTOP_NATIVE_STEP_UP_PATH } from '@shared/remote-desktop-access.js';
// Bundled programmer webfonts (OFL 1.1). JetBrains Mono is the default;
// Cascadia Mono is available in the chat font picker even when it is not
// installed on the user's machine. Only regular + bold weights are loaded
// because italic / other weights are not needed for chat rendering.
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/700.css';
import '@fontsource/cascadia-mono/latin-400.css';
import '@fontsource/cascadia-mono/latin-700.css';

// Global marked config: all links open in new tab
marked.use({
  breaks: true,
  gfm: true,
  renderer: {
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      const titleAttr = title ? ` title="${title}"` : '';
      return `<a href="${href}"${titleAttr} target="_blank" rel="noopener noreferrer">${text}</a>`;
    },
  },
});

applyNativePlatformClasses();
initAppTheme();
initGlobalFontScale();
initUiScale();
installGlobalZoomedInputCaretFix();
installBrowserMemoryWatchdog();
compactPendingSettledStorageOnStartup();
window.addEventListener(NATIVE_HOST_EVENT, () => {
  applyNativePlatformClasses();
  applyUiScale(readUiScale());
});

// The installable remote desktop app (`/remote-desktop/app/`) reuses the two standalone-window screens: the machine wall, or the one
// machine a `?machine=` deep link names. The manifest link is added here so an installed app's own start page keeps it up to date.
const remoteDesktopAppEntry = resolveRemoteDesktopAppEntry(window.location.pathname, window.location.search);
if (remoteDesktopAppEntry) ensureRemoteDesktopAppManifestLink();
// Chromium fires its install prompt once per page load: listen from the start, whatever UI asks for it later.
installPwaInstallCapture();
const remoteDesktopServerId = readRemoteDesktopWindowServerId() ?? remoteDesktopAppEntry?.machineId ?? null;
const remoteDesktopWallEntry = isRemoteDesktopWallWindow() || (remoteDesktopAppEntry !== null && remoteDesktopAppEntry.machineId === null);
const remoteDesktopNativeStepUpEntry = window.location.pathname === REMOTE_DESKTOP_NATIVE_STEP_UP_PATH;
const remoteDesktopGuestEntry = window.__IMCODES_REMOTE_DESKTOP_INVITE_REQUESTED__ === true
  || window.location.pathname === '/remote-desktop/access';
const cloudDocsStandaloneEntry = isCloudDocsStandaloneWindow();
const machineTerminalParams = readMachineTerminalWindowParams();
const isStandaloneEntry = remoteDesktopNativeStepUpEntry
  || remoteDesktopGuestEntry
  || Boolean(remoteDesktopServerId)
  || remoteDesktopWallEntry
  || cloudDocsStandaloneEntry
  || Boolean(machineTerminalParams);
installGlobalKeyboardAvoidance({ publishViewportCssVars: isStandaloneEntry });
async function mountApp(): Promise<void> {
  await initialLocaleReady;
  if (remoteDesktopNativeStepUpEntry) {
    const { RemoteDesktopNativeStepUp } = await import('./pages/RemoteDesktopNativeStepUp.js');
    render(<RemoteDesktopNativeStepUp />, document.getElementById('app')!);
  } else if (remoteDesktopGuestEntry) {
    const { RemoteDesktopGuestAccess } = await import('./components/RemoteDesktopGuestAccess.js');
    document.documentElement.classList.add('remote-desktop-standalone-root');
    render(
      <RemoteDesktopGuestAccess bootstrap={window.__IMCODES_REMOTE_DESKTOP_INVITE_BOOTSTRAP__} />,
      document.getElementById('app')!,
    );
  } else if (remoteDesktopServerId || remoteDesktopWallEntry) {
    const [Entry, { LiveControlHost }, { liveControlFleetRegistry }] = await Promise.all([
      remoteDesktopWallEntry
        ? import('./components/RemoteDesktopWallStandalone.js').then((m) => m.RemoteDesktopWallStandalone)
        : import('./components/RemoteDesktopStandalone.js').then((m) => m.RemoteDesktopStandalone),
      import('./components/LiveControlHost.js'),
      import('./lib/live-control/fleet-registry.js'),
    ]);
    hydrateStandaloneAuthFromStorage();
    document.documentElement.classList.add('remote-desktop-standalone-root');
    window.addEventListener('pagehide', () => {
      liveControlFleetRegistry.resetAccountState();
    }, { once: true });
    render(
      <>
        <Entry serverId={remoteDesktopServerId!} />
        <LiveControlHost />
      </>,
      document.getElementById('app')!,
    );
  } else if (cloudDocsStandaloneEntry) {
    const [{ CloudDocsPanel }, { DownloadTransferCenter }] = await Promise.all([
      import('./components/CloudDocsPanel.js'), import('./components/DownloadTransferCenter.js'),
    ]);
    hydrateStandaloneAuthFromStorage();
    const cloudDocsParams = readCloudDocsWindowParams();
    document.documentElement.classList.add('cloud-docs-standalone-root');
    render(
      <>
        <CloudDocsPanel
          standalone
          initialTab={cloudDocsParams.tab}
          initialFolderId={cloudDocsParams.folderId ?? null}
          initialDocId={cloudDocsParams.docId ?? null}
        />
        <DownloadTransferCenter />
        <GlobalInlineVoiceController />
      </>,
      document.getElementById('app')!,
    );
  } else if (machineTerminalParams) {
    const { MachineTerminalStandalone } = await import('./components/MachineTerminalStandalone.js');
    hydrateStandaloneAuthFromStorage();
    document.documentElement.classList.add('machine-terminal-standalone-root');
    render(
      <MachineTerminalStandalone
        serverId={machineTerminalParams.serverId}
        initialShell={machineTerminalParams.shell}
        accountUserId={machineTerminalParams.accountUserId}
      />,
      document.getElementById('app')!,
    );
  } else {
    render(
      <>
        <App />
        <GlobalInlineVoiceController />
      </>,
      document.getElementById('app')!,
    );
  }

  if (isStandaloneEntry) {
    dismissHtmlSplashForDirectEntry();
  }
}
void mountApp();
