import type { TFunction } from 'i18next';
import {
  isExternalRemoteDesktopDisplayId,
  type RemoteDesktopDisplay,
} from '@shared/remote-desktop.js';

const RAW_DISPLAY_LABEL_RE = /^(?:\\\\\.\\|macos-display:|linux-display:|win-display:|display:)/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function sanitizeExternalDisplayLabel(
  displayId: string,
  rawLabel: string | undefined,
): string | null {
  if (typeof rawLabel !== 'string') return null;
  const trimmed = rawLabel.trim();
  if (!trimmed || trimmed === displayId) return null;
  if (RAW_DISPLAY_LABEL_RE.test(trimmed) || CONTROL_CHAR_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * What a viewer calls one display of the remote machine.
 *
 * Physical displays report technical labels -- `\\.\DISPLAY1` on Windows,
 * internal ids such as `macos-display:5:3` on macOS and Linux -- and two
 * identical monitors share one model name anyway, so they stay named purely
 * by their position in the node's list (with the main display marked).
 * External display sources (`ext_*`) may carry a sanitized human-readable
 * label that is appended after the positional base name.
 */
export function remoteDesktopDisplayName(
  t: TFunction,
  displays: readonly Pick<RemoteDesktopDisplay, 'id'>[],
  display: Pick<RemoteDesktopDisplay, 'id' | 'primary'> & { label?: string },
): string {
  const number = displays.findIndex((candidate) => candidate.id === display.id) + 1;
  const baseName = display.primary
    ? t('remote_desktop.display_name_main', { number })
    : t('remote_desktop.display_name', { number });
  if (!isExternalRemoteDesktopDisplayId(display.id)) {
    return baseName;
  }
  const externalLabel = sanitizeExternalDisplayLabel(display.id, display.label);
  return externalLabel ? `${baseName} · ${externalLabel}` : baseName;
}
