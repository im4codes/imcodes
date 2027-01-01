/**
 * Sweep orphaned `imcodes-pty-<pid>-<rand>` FIFO temp dirs left by dead daemon processes.
 */
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function sweepOrphanPtyFifos(tmpDir = os.tmpdir()): Promise<void> {
  try {
    const entries = await fsp.readdir(tmpDir);
    for (const entry of entries) {
      const match = /^imcodes-pty-(\d+)-/.exec(entry);
      if (!match) continue;
      if (isPidAlive(Number(match[1]))) continue;
      await fsp.rm(path.join(tmpDir, entry), { recursive: true, force: true }).catch(() => {});
    }
  } catch {
    // Best-effort cleanup
  }
}
