import type { TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';
import {
  isExternalRemoteDesktopDisplayId,
  REMOTE_DESKTOP_DATA_MSG,
  REMOTE_DESKTOP_EXTERNAL_DISPLAY_ID_PREFIX,
  REMOTE_DESKTOP_PROTOCOL_VERSION,
  validateRemoteDesktopDataMessage,
} from '@shared/remote-desktop.js';
import { remoteDesktopDisplayName } from '../src/remote-desktop-display-name.js';

const t = ((key: string, values?: { number?: number }) => (
  key === 'remote_desktop.display_name_main'
    ? `Display ${values?.number} · Main`
    : `Display ${values?.number}`
)) as unknown as TFunction;

describe('remoteDesktopDisplayName', () => {
  it('exports neutral external display id prefix and rejects bare prefix', () => {
    expect(REMOTE_DESKTOP_EXTERNAL_DISPLAY_ID_PREFIX).toBe('ext_');
    expect(isExternalRemoteDesktopDisplayId('ext_secondary')).toBe(true);
    expect(isExternalRemoteDesktopDisplayId('ext_')).toBe(false);
    expect(isExternalRemoteDesktopDisplayId('macos-display:5:3')).toBe(false);
  });

  it('numbers displays in the node\'s order and marks the main one', () => {
    // What node m3 reports for two identical 5K monitors.
    const displays = [
      { id: 'macos-display:5:3', primary: true, label: 'Studio Display' },
      { id: 'macos-display:5:5', primary: false, label: '\\\\.\\DISPLAY2' },
    ];
    expect(displays.map((display) => remoteDesktopDisplayName(t, displays, display)))
      .toEqual(['Display 1 · Main', 'Display 2']);
  });

  it('keeps a display\'s number when a caller lists only some of them', () => {
    const displays = [
      { id: 'one', primary: true },
      { id: 'two', primary: false },
      { id: 'three', primary: false },
    ];
    expect(remoteDesktopDisplayName(t, displays, displays[2]!)).toBe('Display 3');
  });

  it('appends sanitized custom label for ext_* displays and ignores raw technical labels', () => {
    const displays = [
      { id: 'win-display:1', primary: true, label: '\\\\.\\DISPLAY1' },
      { id: 'ext_canvas', primary: false, label: '  Second Workspace  ' },
      { id: 'ext_raw_win', primary: false, label: '\\\\.\\DISPLAY2' },
      { id: 'ext_raw_mac', primary: false, label: 'macos-display:5:3' },
      { id: 'ext_echo', primary: false, label: 'ext_echo' },
      { id: 'ext_blank', primary: false, label: '   ' },
      { id: 'ext_ctrl', primary: false, label: 'Bad\nLabel' },
    ];
    expect(displays.map((display) => remoteDesktopDisplayName(t, displays, display))).toEqual([
      'Display 1 · Main',
      'Display 2 · Second Workspace',
      'Display 3',
      'Display 4',
      'Display 5',
      'Display 6',
      'Display 7',
    ]);
  });

  it('keeps Display #N Main formatting when an ext_* display is primary', () => {
    const displays = [{ id: 'ext_primary', primary: true, label: 'Virtual Monitor' }];
    expect(remoteDesktopDisplayName(t, displays, displays[0]!))
      .toBe('Display 1 · Main · Virtual Monitor');
  });

  it('preserves strict hasExactKeys wire schema on DISPLAY_TOPOLOGY RemoteDesktopDisplay', () => {
    const valid = validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: '11111111-1111-4111-8111-111111111111',
      sequence: 1,
      layoutRevision: 1,
      displays: [{
        id: 'ext_secondary',
        label: 'Secondary Monitor',
        primary: false,
        available: true,
        width: 1920,
        height: 1080,
        dpiScale: 1,
        rotation: 0,
      }],
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.type).toBe(REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY);
    }

    const withExtraField = validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: '11111111-1111-4111-8111-111111111111',
      sequence: 1,
      layoutRevision: 1,
      displays: [{
        id: 'ext_secondary',
        label: 'Secondary Monitor',
        primary: false,
        available: true,
        width: 1920,
        height: 1080,
        dpiScale: 1,
        rotation: 0,
        extraUnsupportedField: true,
      }],
    });
    expect(withExtraField.ok).toBe(false);
  });
});
