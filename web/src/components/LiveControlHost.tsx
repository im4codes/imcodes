import { LiveControlDock } from './LiveControlDock.js';
import { LiveControlSettingsModal } from './LiveControlSettingsModal.js';

/**
 * Self-contained root leaf for Live Control. Mounted once in `app.tsx` so
 * live audio/video state never causes root `App()` rerenders.
 */
export function LiveControlHost() {
  return (
    <>
      <LiveControlDock />
      <LiveControlSettingsModal />
    </>
  );
}
