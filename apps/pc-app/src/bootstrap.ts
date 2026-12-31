import { join } from 'node:path';
import { app } from 'electron';
import { bootWithCrashGuard, installMainProcessCrashGuard } from './main-process-guard.js';

const mainCrashGuard = installMainProcessCrashGuard({
  resolveLogFilePath: () => {
    try {
      return join(app.getPath('userData'), 'pc-app-crash-guard.log');
    } catch {
      return null;
    }
  },
});

await bootWithCrashGuard(() => import('./main.js'), mainCrashGuard);
