import { cpSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { stripMacosMetadataFiles } from '../../../scripts/macos-release-signing.mjs';
import { REPO_ROOT, resolveMacosAppBundlePath } from './after-sign.mjs';

const ELECTRON_BUILDER_UNIVERSAL_ARCH = 4;

/**
 * 1. Inject pre-merged universal `daemon-runtime/` into `IM.codes.app/Contents/Resources/`
 *    after `@electron/universal` finishes combining the Electron host shell, avoiding
 *    slow multi-GB node_modules tree scans and single-arch Mach-O rejections during merge.
 * 2. Strip any macOS AppleDouble / metadata files (`._*`, `.DS_Store`, `__MACOSX`) on ALL
 *    darwin architectures before `electron-builder` signs the `.app` bundle so they cannot
 *    be sealed into `_CodeSignature/CodeResources` and subsequently eaten by `ditto -x -k`.
 */
export default async function afterPack(context) {
  if (context?.electronPlatformName !== 'darwin') {
    return;
  }
  const appPath = resolveMacosAppBundlePath(context);
  if (context?.arch === ELECTRON_BUILDER_UNIVERSAL_ARCH) {
    const macStageDir = process.env.IMCODES_PC_APP_MAC_STAGE_DIR?.trim()
      || resolve(REPO_ROOT, '.pc-app-stage', 'darwin');
    const srcDaemonRuntime = join(macStageDir, 'daemon-runtime');
    if (existsSync(srcDaemonRuntime)) {
      const destDaemonRuntime = join(appPath, 'Contents', 'Resources', 'daemon-runtime');
      rmSync(destDaemonRuntime, { recursive: true, force: true });
      cpSync(srcDaemonRuntime, destDaemonRuntime, { recursive: true, verbatimSymlinks: true });
    }
  }
  if (existsSync(appPath)) {
    stripMacosMetadataFiles(appPath);
  }
}
