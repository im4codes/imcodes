import { describe, expect, it } from 'vitest';
import {
  CONTROLLED_NODE_ADVERTISED_MAX_ITEMS_FOR_OLDER_SERVERS,
  CONTROLLED_NODE_CAPABILITIES,
  CONTROLLED_NODE_CAPABILITY_MAX_ITEMS,
  parseAdvertisedControlledNodeCapabilities,
} from '../../shared/controlled-node-capabilities.js';

// A controlled node sends its capability list in the auth frame. A server that
// predates CONTROLLED_NODE_CAPABILITY_MAX_ITEMS = 48 enforced 32 and answered a
// longer list by closing the connection (`invalid_capabilities`, code 4002): the
// node could not connect at all until that server was upgraded. The registry is
// longer than any one node's advertisement because each platform and KVM role
// has its own entries (Windows desktop, macOS desktop, Linux desktop, and
// headless AIKVM hardware each advertise their own subset; `ws_client.rs` also
// hard-caps the wire list at 32 items).
const OTHER_PLATFORMS: Record<string, string[]> = {
  windows: ['.macos.', '.linux.', 'macos', 'linux', 'kvm.'],
  macos: ['.windows.', '.linux.', 'windows', 'linux', 'kvm.'],
  linux: ['.windows.', '.macos.', 'windows', 'macos', 'kvm.'],
  linux_aikvm: ['remote.desktop.', 'remote_desktop.'],
  linux_kvm_webrtc: [
    '.windows.',
    '.macos.',
    'windows',
    'macos',
    '.portal-pipewire.',
    '.x11.',
    '.installable.',
    '.worker_refresh.',
    '.auto_unlock.',
    '.lock_screen.',
    '.privacy.',
    '.consent.',
    '.branding.',
    '.shell.',
    '.display.control.',
    '.clipboard.explicit.',
    'remote.desktop.windows.',
    'remote.desktop.configuring.',
  ],
};

describe('controlled node capability advertisement bound', () => {
  it('no platform advertises more than older servers accept', () => {
    for (const [platform, excluded] of Object.entries(OTHER_PLATFORMS)) {
      const advertised = CONTROLLED_NODE_CAPABILITIES.filter((capability) => !excluded.some((marker) => capability.includes(marker)));
      expect(
        advertised.length,
        `A ${platform} node would advertise ${advertised.length} capabilities. Servers older than the ${CONTROLLED_NODE_CAPABILITY_MAX_ITEMS}-item bound `
        + `close the connection above ${CONTROLLED_NODE_ADVERTISED_MAX_ITEMS_FOR_OLDER_SERVERS} (invalid_capabilities, 4002), locking the node out. `
        + 'Do not add a capability past that: fold it into an existing one, or retire one, or first make sure no such server is still deployed.',
      ).toBeLessThanOrEqual(CONTROLLED_NODE_ADVERTISED_MAX_ITEMS_FOR_OLDER_SERVERS);
    }
  });

  it('keeps the receiver bound at or above the registry, and above what older servers accept', () => {
    expect(CONTROLLED_NODE_CAPABILITIES.length).toBeLessThanOrEqual(CONTROLLED_NODE_CAPABILITY_MAX_ITEMS);
    expect(CONTROLLED_NODE_CAPABILITY_MAX_ITEMS).toBeGreaterThan(CONTROLLED_NODE_ADVERTISED_MAX_ITEMS_FOR_OLDER_SERVERS);
  });

  it('a server still accepts the longest real advertisement (the registry share of the busiest platform)', () => {
    const windows = CONTROLLED_NODE_CAPABILITIES.filter((capability) => !OTHER_PLATFORMS.windows!.some((marker) => capability.includes(marker)));
    expect(parseAdvertisedControlledNodeCapabilities(windows)).toEqual({ ok: true, value: windows });
  });
});
