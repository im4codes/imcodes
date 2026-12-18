import { cpSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { REPO_ROOT, resolveMacosAppBundlePath } from './after-sign.mjs';

const ELECTRON_BUILDER_UNIVERSAL_ARCH = 4;

/**
 * Inject pre-merged universal `daemon-runtime/` into `IM.codes.app/Contents/Resources/`
 * after `@electron/universal` finishes combining the Electron host shell, avoiding
 * slow multi-GB node_modules tree scans and single-arch Mach-O rejections during merge.
 */
export default async function afterPack(context) {
  if (context?.electronPlatformName !== 'darwin' || context?.arch !== ELECTRON_BUILDER_UNIVERSAL_ARCH) {
    return;
  }
  const macStageDir = process.env.IMCODES_PC_APP_MAC_STAGE_DIR?.trim()
    || resolve(REPO_ROOT, '.pc-app-stage', 'darwin');
  const srcDaemonRuntime = join(macStageDir, 'daemon-runtime');
  if (!existsSync(srcDaemonRuntime)) {
    return;
  }
  const appPath = resolveMacosAppBundlePath(context);
  const destDaemonRuntime = join(appPath, 'Contents', 'Resources', 'daemon-runtime');
  rmSync(destDaemonRuntime, { recursive: true, force: true });
  cpSync(srcDaemonRuntime, destDaemonRuntime, { recursive: true, verbatimSymlinks: true });
}
