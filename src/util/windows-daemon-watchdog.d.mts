export function canonicalWatchdogPath(homePath: string): string;
export function watchdogCommandLineMatchesHome(
  commandLine: string,
  stateHome: string,
  defaultStateHome?: string,
): boolean;
export function parseWatchdogProcessListing(
  output: string,
  stateHome: string,
  defaultStateHome?: string,
): number[];
export function daemonCommandLineMatchesHome(
  commandLine: string,
  stateHome: string,
  defaultStateHome?: string,
): boolean;
export function parseDaemonProcessListing(
  output: string,
  stateHome: string,
  defaultStateHome?: string,
): number[];
export function normalizeWindowsTaskHome(home: string): string;
export function windowsHomeHash(home: string): string;
export function windowsTaskName(
  role: 'daemon' | 'watchdog' | 's4u-guard',
  stateHome: string,
  defaultHome?: string,
): string;

export type WindowsDaemonTaskStatus = 'healthy' | 'legacy' | 'custom' | 'disabled' | 'foreign' | 'missing' | 'unavailable' | 'manual';
export interface WindowsDaemonTaskInspection {
  status: WindowsDaemonTaskStatus;
  xml?: string;
}
export function classifyWindowsDaemonTask(registration: unknown, vbsPath: string, systemRoot?: string): WindowsDaemonTaskStatus;
export function inspectWindowsDaemonTask(taskName: string, vbsPath: string, run?: (script: string) => string): WindowsDaemonTaskInspection;
export function repairWindowsLegacyDaemonTask(taskName: string, inspection: WindowsDaemonTaskInspection, run?: (script: string) => string): boolean;
export function hasManagedWindowsLauncher(stateHome: string): boolean;
export function hasManagedWindowsStartup(stateHome: string, defaultHome: string, taskName: string): boolean;
