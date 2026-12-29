import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  defaultDaemonLockMetadataPath,
  ownerMatchesLiveProcess,
  ownerRemainsAuthoritative,
  probeProcessLiveness,
  probeProcessStartToken,
  readInstanceLockMetadata,
} from './daemon-lock-identity.mjs';

export { probeProcessLiveness, probeProcessStartToken };

export const DAEMON_RUNTIME_STAGING_PREFIX = '.staging-';
export const DAEMON_RUNTIME_PREVIOUS_STATE_FILE = '.previous-target.json';
export const DAEMON_RUNTIME_SWITCH_STATE_FILE = '.switch-state.json';
export const DAEMON_RUNTIME_LOCK_DIR_NAME = 'daemon-runtime-upgrade.lock.d';
export const DAEMON_RUNTIME_LOCK_OWNER_FILE = 'owner.json';
export const UPGRADE_COOLDOWN_SENTINEL_FILE = 'last-upgrade-at';
export const WINDOWS_TRANSIENT_UPGRADE_LOCK_FILE = 'upgrade.lock';

const DEFAULT_LOCK_STALE_MS = 30 * 60_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 20_000;
const DEFAULT_SETTLE_MS = 1_000;
const SAFE_BASENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export function sleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.trunc(ms));
}

function writeFileAtomicSync(filePath, content, encoding) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmpPath, content, encoding ? { encoding } : undefined);
  renameSync(tmpPath, filePath);
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

export function readPackageVersionSync(layoutDir) {
  try {
    const raw = JSON.parse(readFileSync(join(layoutDir, 'package', 'package.json'), 'utf8'));
    if (raw && typeof raw.version === 'string' && raw.version.trim().length > 0) {
      return raw.version.trim();
    }
  } catch {
    // ignore missing or malformed package.json
  }
  return undefined;
}

function normalizeVersionTag(ver) {
  return String(ver || '').trim().replace(/^v/iu, '');
}

function versionsMatch(a, b) {
  return Boolean(a && b) && normalizeVersionTag(a) === normalizeVersionTag(b);
}

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readLockOwnerRecord(lockDir) {
  return readJsonSafe(join(lockDir, DAEMON_RUNTIME_LOCK_OWNER_FILE));
}

export function readRuntimeUpgradeLockOwner(stateDir) {
  return readLockOwnerRecord(join(resolve(stateDir), DAEMON_RUNTIME_LOCK_DIR_NAME));
}

export function readHandoffDecisionRecord(decisionFile) {
  if (!decisionFile) return null;
  const parsed = readJsonSafe(decisionFile);
  if (!parsed || typeof parsed !== 'object') return null;
  if (parsed.decision !== 'claimed' && parsed.decision !== 'cancelled') return null;
  return parsed;
}

export function tryFenceHandoffDecision(decisionFile, record) {
  const resolved = resolve(decisionFile);
  mkdirSync(dirname(resolved), { recursive: true });
  try {
    writeFileSync(resolved, JSON.stringify(record, null, 2), {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    return { won: true, record };
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'EEXIST') {
      return { won: false, record: readHandoffDecisionRecord(resolved) };
    }
    throw err;
  }
}

function isLockOwnerStale(owner, staleMs) {
  if (!owner || typeof owner !== 'object') return true;
  if (owner.handoffPending === true) {
    const deadline = typeof owner.handoffDeadlineAt === 'number' ? owner.handoffDeadlineAt : 0;
    if (Date.now() < deadline) return false;
    return true;
  }
  const pid = typeof owner.pid === 'number' ? owner.pid : null;
  if (!pid || pid <= 1) return true;
  const liveness = probeProcessLiveness(pid);
  if (liveness.status === 'reclaimable') return true;
  if (typeof owner.startToken === 'string' && owner.startToken.length > 0) {
    if (!ownerRemainsAuthoritative({ startToken: owner.startToken }, liveness)) {
      return true;
    }
  }
  if (typeof owner.acquiredAt === 'number' && Date.now() - owner.acquiredAt > staleMs) {
    return true;
  }
  return false;
}

export function acquireRuntimeUpgradeLock(stateDir, options = {}) {
  const resolvedState = resolve(stateDir);
  mkdirSync(resolvedState, { recursive: true });
  const lockDir = join(resolvedState, DAEMON_RUNTIME_LOCK_DIR_NAME);
  const ownerPath = join(lockDir, DAEMON_RUNTIME_LOCK_OWNER_FILE);
  const waitMs = typeof options.waitMs === 'number' ? Math.max(0, options.waitMs) : 0;
  const staleMs = typeof options.staleMs === 'number' ? Math.max(1_000, options.staleMs) : DEFAULT_LOCK_STALE_MS;
  const deadline = Date.now() + waitMs;

  while (true) {
    try {
      mkdirSync(lockDir);
      const ownerToken = randomBytes(16).toString('hex');
      const now = Date.now();
      const holder = options.holder === 'detached_runner' || options.mode === 'detached_runner'
        ? 'detached_runner'
        : 'parent';
      const record = {
        ownerToken,
        pid: process.pid,
        startToken: probeProcessStartToken(process.pid),
        acquiredAt: now,
        updatedAt: now,
        mode: options.mode ?? 'in_process',
        holder,
        handoffState: 'none',
        handoffPending: false,
      };
      writeFileAtomicSync(ownerPath, JSON.stringify(record, null, 2), 'utf8');
      return { lockDir, ownerPath, ownerToken };
    } catch (err) {
      if (!err || typeof err !== 'object' || !('code' in err) || err.code !== 'EEXIST') {
        throw err;
      }

      // Owner file creation right after mkdir is tiny but non-zero; wait briefly if missing.
      let owner = readLockOwnerRecord(lockDir);
      if (!owner) {
        for (let i = 0; i < 10 && !owner; i += 1) {
          sleepSync(25);
          owner = readLockOwnerRecord(lockDir);
        }
      }

      if (isLockOwnerStale(owner, staleMs)) {
        const expectedStaleToken = owner && typeof owner.ownerToken === 'string' ? owner.ownerToken : null;
        let blockedByLateClaim = false;
        if (owner && owner.handoffPending === true && typeof owner.handoffDecisionFile === 'string') {
          try {
            const fence = tryFenceHandoffDecision(owner.handoffDecisionFile, {
              decision: 'cancelled',
              runnerId: typeof owner.handoffRunnerId === 'string' ? owner.handoffRunnerId : null,
              reason: 'stale_handoff_reclaimed',
              decidedAt: Date.now(),
            });
            if (!fence.won && fence.record?.decision === 'claimed' && typeof fence.record.pid === 'number') {
              const liveness = probeProcessLiveness(fence.record.pid);
              if (liveness.status !== 'reclaimable') {
                blockedByLateClaim = true;
              }
            }
          } catch {
            // best effort fence if decision file parent was deleted
          }
        }
        const currentOwner = readLockOwnerRecord(lockDir);
        const stillSameOwner =
          (!expectedStaleToken && !currentOwner)
          || (currentOwner && currentOwner.ownerToken === expectedStaleToken);
        if (!blockedByLateClaim && stillSameOwner) {
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      }

      if (Date.now() < deadline) {
        sleepSync(100);
        continue;
      }
      const holderPid = owner && typeof owner.pid === 'number' ? owner.pid : 'unknown';
      throw new Error(`daemon_runtime_upgrade_in_progress:pid_${holderPid}`);
    }
  }
}

export function transferRuntimeUpgradeLock(stateDir, expectedOwnerToken, patch = {}) {
  const lockDir = join(resolve(stateDir), DAEMON_RUNTIME_LOCK_DIR_NAME);
  const ownerPath = join(lockDir, DAEMON_RUNTIME_LOCK_OWNER_FILE);
  const owner = readLockOwnerRecord(lockDir);
  if (!owner || owner.ownerToken !== expectedOwnerToken) {
    throw new Error('daemon_runtime_upgrade_lock_not_owned');
  }
  const now = Date.now();
  const handoffTimeoutMs = typeof patch.handoffTimeoutMs === 'number' ? Math.max(5_000, patch.handoffTimeoutMs) : 30_000;
  const next = {
    ...owner,
    ...patch,
    ownerToken: expectedOwnerToken,
    holder: 'parent',
    handoffState: typeof patch.handoffState === 'string' ? patch.handoffState : 'pending',
    handoffPending: true,
    handoffDeadlineAt: now + handoffTimeoutMs,
    updatedAt: now,
  };
  writeFileAtomicSync(ownerPath, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

export function markRuntimeUpgradeHandoffUncertain(stateDir, expectedOwnerToken, patch = {}) {
  const lockDir = join(resolve(stateDir), DAEMON_RUNTIME_LOCK_DIR_NAME);
  const ownerPath = join(lockDir, DAEMON_RUNTIME_LOCK_OWNER_FILE);
  const owner = readLockOwnerRecord(lockDir);
  if (!owner || owner.ownerToken !== expectedOwnerToken) return null;
  if (owner.holder === 'detached_runner' || owner.handoffState === 'claimed' || owner.handoffState === 'cancelled') {
    return owner;
  }
  const now = Date.now();
  const handoffTimeoutMs = typeof patch.handoffTimeoutMs === 'number' ? Math.max(5_000, patch.handoffTimeoutMs) : 30_000;
  const next = {
    ...owner,
    ...patch,
    ownerToken: expectedOwnerToken,
    holder: 'parent',
    handoffState: 'uncertain',
    handoffPending: true,
    handoffDeadlineAt: now + handoffTimeoutMs,
    updatedAt: now,
  };
  writeFileAtomicSync(ownerPath, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

export function cancelHandoffRuntimeUpgradeLock(stateDir, expectedOwnerToken, options = {}) {
  const lockDir = join(resolve(stateDir), DAEMON_RUNTIME_LOCK_DIR_NAME);
  const ownerPath = join(lockDir, DAEMON_RUNTIME_LOCK_OWNER_FILE);
  const ownerBefore = readLockOwnerRecord(lockDir);
  const decisionFile = options.handoffDecisionFile
    ?? (ownerBefore && typeof ownerBefore.handoffDecisionFile === 'string' ? ownerBefore.handoffDecisionFile : undefined);
  let decisionRecord = null;
  if (decisionFile) {
    const fence = tryFenceHandoffDecision(decisionFile, {
      decision: 'cancelled',
      runnerId: options.expectedRunnerId
        ?? (ownerBefore && typeof ownerBefore.handoffRunnerId === 'string' ? ownerBefore.handoffRunnerId : null),
      reason: options.reason ?? 'definite_refusal',
      decidedAt: Date.now(),
    });
    decisionRecord = fence.record;
    if (!fence.won && fence.record?.decision === 'claimed') {
      return {
        cancelled: false,
        claimedByRunner: true,
        owner: readLockOwnerRecord(lockDir),
        decisionRecord,
      };
    }
  }

  const owner = readLockOwnerRecord(lockDir);
  if (owner && owner.ownerToken === expectedOwnerToken) {
    if (owner.holder === 'detached_runner' || owner.handoffState === 'claimed') {
      return { cancelled: false, claimedByRunner: true, owner, decisionRecord };
    }
    const now = Date.now();
    const next = {
      ...owner,
      holder: 'parent',
      handoffState: 'cancelled',
      handoffPending: false,
      cancelledAt: now,
      updatedAt: now,
    };
    delete next.handoffDeadlineAt;
    writeFileAtomicSync(ownerPath, JSON.stringify(next, null, 2), 'utf8');
    return { cancelled: true, claimedByRunner: false, owner: next, decisionRecord };
  }
  return { cancelled: true, claimedByRunner: false, owner: null, decisionRecord };
}

export function claimHandoffRuntimeUpgradeLock(stateDir, expectedOwnerToken, patch = {}) {
  const lockDir = join(resolve(stateDir), DAEMON_RUNTIME_LOCK_DIR_NAME);
  const ownerPath = join(lockDir, DAEMON_RUNTIME_LOCK_OWNER_FILE);
  const owner = readLockOwnerRecord(lockDir);
  if (!owner || owner.ownerToken !== expectedOwnerToken) {
    throw new Error('daemon_runtime_upgrade_lock_handoff_invalid');
  }
  if (owner.handoffState === 'cancelled') {
    throw new Error('daemon_runtime_upgrade_lock_handoff_cancelled:owner_cancelled');
  }
  const expectedRunnerId = typeof patch.expectedRunnerId === 'string' && patch.expectedRunnerId
    ? patch.expectedRunnerId
    : undefined;
  if (expectedRunnerId && typeof owner.handoffRunnerId === 'string' && owner.handoffRunnerId !== expectedRunnerId) {
    throw new Error('daemon_runtime_upgrade_lock_handoff_invalid:runner_mismatch');
  }

  const decisionFile = typeof patch.handoffDecisionFile === 'string' && patch.handoffDecisionFile
    ? patch.handoffDecisionFile
    : (typeof owner.handoffDecisionFile === 'string' ? owner.handoffDecisionFile : undefined);
  if (decisionFile) {
    const runnerId = expectedRunnerId ?? (typeof owner.handoffRunnerId === 'string' ? owner.handoffRunnerId : null);
    const fence = tryFenceHandoffDecision(decisionFile, {
      decision: 'claimed',
      runnerId,
      pid: process.pid,
      decidedAt: Date.now(),
    });
    const ownExistingClaim = Boolean(
      !fence.won
      && fence.record?.decision === 'claimed'
      && fence.record.pid === process.pid
      && (!runnerId || !fence.record.runnerId || fence.record.runnerId === runnerId),
    );
    if (!fence.won && !ownExistingClaim) {
      throw new Error(`daemon_runtime_upgrade_lock_handoff_cancelled:${fence.record?.decision ?? 'unknown'}`);
    }
  }

  const recheckedOwner = readLockOwnerRecord(lockDir);
  if (!recheckedOwner || recheckedOwner.ownerToken !== expectedOwnerToken || recheckedOwner.handoffState === 'cancelled') {
    throw new Error('daemon_runtime_upgrade_lock_handoff_cancelled:owner_cancelled');
  }

  const now = Date.now();
  const next = {
    ...recheckedOwner,
    ...patch,
    ownerToken: expectedOwnerToken,
    holder: 'detached_runner',
    handoffState: 'claimed',
    pid: process.pid,
    startToken: probeProcessStartToken(process.pid),
    handoffPending: false,
    updatedAt: now,
  };
  delete next.handoffDeadlineAt;
  delete next.expectedRunnerId;
  writeFileAtomicSync(ownerPath, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

export function releaseRuntimeUpgradeLock(stateDir, expectedOwnerToken, options = {}) {
  if (!expectedOwnerToken) return false;
  const lockDir = join(resolve(stateDir), DAEMON_RUNTIME_LOCK_DIR_NAME);
  const owner = readLockOwnerRecord(lockDir);
  if (!owner || owner.ownerToken !== expectedOwnerToken) {
    return false;
  }
  if (options && typeof options === 'object') {
    if (options.expectedHolder && owner.holder && owner.holder !== options.expectedHolder) {
      return false;
    }
    if (options.expectedHolder === 'parent' && owner.handoffState === 'claimed') {
      return false;
    }
    if (typeof options.expectedPid === 'number' && owner.pid !== options.expectedPid) {
      return false;
    }
    if (options.expectedRunnerId && owner.handoffRunnerId && owner.handoffRunnerId !== options.expectedRunnerId) {
      return false;
    }
  }
  rmSync(lockDir, { recursive: true, force: true });
  return true;
}

export function writeUpgradeCooldownSentinel(stateDir, nowMs = Date.now()) {
  const sentinelPath = join(resolve(stateDir), UPGRADE_COOLDOWN_SENTINEL_FILE);
  writeFileAtomicSync(sentinelPath, `${Math.trunc(nowMs)}\n`, 'utf8');
  return sentinelPath;
}

export function readVerifiedDaemonIdentity(stateDir, platform = process.platform, options = {}) {
  const resolvedState = resolve(stateDir);
  const lockMeta = readInstanceLockMetadata(defaultDaemonLockMetadataPath(resolvedState));
  const runtimeMeta = readJsonSafe(join(resolvedState, 'daemon-runtime.json'));

  if (!lockMeta || !Number.isInteger(lockMeta.pid) || lockMeta.pid <= 1) {
    return null;
  }

  const probe = typeof options.probeLiveness === 'function'
    ? options.probeLiveness
    : (pid) => probeProcessLiveness(pid, platform);
  const liveness = probe(lockMeta.pid);
  if (!ownerMatchesLiveProcess(lockMeta, liveness)) {
    return null;
  }

  return {
    pid: lockMeta.pid,
    startToken: lockMeta.startToken,
    source: 'daemon_lock',
    socketPath: lockMeta.socketPath,
    version: runtimeMeta && typeof runtimeMeta.version === 'string' ? runtimeMeta.version.trim() : null,
    startedAt: runtimeMeta && typeof runtimeMeta.startedAt === 'number' ? runtimeMeta.startedAt : null,
  };
}

export function stopVerifiedDaemon(identity, options = {}) {
  if (!identity || !Number.isInteger(identity.pid) || identity.pid <= 1) return false;
  if (typeof identity.startToken !== 'string' || !identity.startToken) return false;
  const platform = options.platform ?? process.platform;
  const pid = identity.pid;
  const probe = typeof options.probeLiveness === 'function'
    ? options.probeLiveness
    : (targetPid) => probeProcessLiveness(targetPid, platform);

  // Fail-closed: only signal a PID when live liveness positively matches the recorded startToken.
  if (!ownerMatchesLiveProcess(identity, probe(pid))) {
    return false;
  }

  if (platform === 'win32') {
    try {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 10_000,
      });
    } catch {
      // ignore if already exited
    }
    return true;
  }

  try { process.kill(pid, 'SIGTERM'); } catch { return false; }
  const graceMs = typeof options.graceMs === 'number' ? options.graceMs : 5_000;
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    sleepSync(100);
  }
  if (isProcessAlive(pid)) {
    const liveAfterGrace = probe(pid);
    if (!ownerMatchesLiveProcess(identity, liveAfterGrace)) {
      return liveAfterGrace.status === 'reclaimable';
    }
    try { process.kill(pid, 'SIGKILL'); } catch {}
    sleepSync(200);
  }
  return !isProcessAlive(pid);
}

function readPreviousStateFile(runtimeRoot) {
  const parsed = readJsonSafe(join(runtimeRoot, DAEMON_RUNTIME_PREVIOUS_STATE_FILE));
  if (!parsed || typeof parsed !== 'object') return {};
  return {
    previousTarget: typeof parsed.previousTarget === 'string' ? parsed.previousTarget : undefined,
    previousVersion: typeof parsed.previousVersion === 'string' ? parsed.previousVersion : undefined,
  };
}

export function readCurrentPointerTarget(runtimeRoot) {
  const currentPath = join(runtimeRoot, 'current');
  if (!existsSync(currentPath)) return {};
  try {
    const st = lstatSync(currentPath);
    const targetPath = st.isSymbolicLink()
      ? resolve(dirname(currentPath), readlinkSync(currentPath))
      : resolve(currentPath);
    const version = readPackageVersionSync(targetPath) ?? basename(targetPath);
    return {
      targetPath,
      version,
      isSymbolicLink: st.isSymbolicLink(),
      isDirectory: st.isDirectory(),
    };
  } catch {
    return {};
  }
}

function choosePreservedRealDirDestination(resolvedRoot, resolvedRelease, prevVersion, nonce) {
  const releasesDir = join(resolvedRoot, 'releases');
  mkdirSync(releasesDir, { recursive: true });
  if (prevVersion && SAFE_BASENAME_RE.test(prevVersion)) {
    const cleanCandidate = join(releasesDir, prevVersion);
    if (resolve(cleanCandidate) !== resolve(resolvedRelease) && !existsSync(cleanCandidate)) {
      return cleanCandidate;
    }
  }
  const safeTag = prevVersion && SAFE_BASENAME_RE.test(prevVersion) ? prevVersion : 'legacy';
  return join(releasesDir, `.prev-${safeTag}-${nonce}`);
}

function cleanupTransientCurrentEntries(resolvedRoot) {
  try {
    for (const entry of readdirSync(resolvedRoot)) {
      if (entry.startsWith('.current-next-') || entry.startsWith('.current-prev-')) {
        rmSync(join(resolvedRoot, entry), { recursive: true, force: true });
      }
    }
  } catch {
    // ignore missing runtime root
  }
}

export function writeSwitchStateRecord(resolvedRoot, record) {
  writeFileAtomicSync(
    join(resolvedRoot, DAEMON_RUNTIME_SWITCH_STATE_FILE),
    JSON.stringify(record, null, 2),
    'utf8',
  );
}

/**
 * Recover an interrupted `daemon-runtime` switch transaction before inspecting or
 * mutating `current` (notably crashes between rename #1 and rename #2 where
 * `current` is absent/dangling while `.switch-state.json` records `switching`).
 */
export function recoverInterruptedDaemonRuntimeSwitch(runtimeRoot, platform = process.platform, options = {}) {
  const resolvedRoot = resolve(runtimeRoot);
  if (!existsSync(resolvedRoot)) return { recovered: false };

  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const currentLink = join(resolvedRoot, 'current');
  const switchState = readJsonSafe(join(resolvedRoot, DAEMON_RUNTIME_SWITCH_STATE_FILE));
  const prevState = readPreviousStateFile(resolvedRoot);

  let currentSt = null;
  try {
    currentSt = lstatSync(currentLink);
  } catch {
    currentSt = null;
  }

  const currentDanglingSymlink = Boolean(currentSt && currentSt.isSymbolicLink() && !existsSync(currentLink));
  const currentMissingOrDangling = !currentSt || currentDanglingSymlink;

  const candidatePrev =
    (switchState && typeof switchState.previousTarget === 'string' && switchState.previousTarget.trim()
      ? switchState.previousTarget.trim()
      : undefined)
    ?? prevState.previousTarget;
  const prevVer =
    (switchState && typeof switchState.previousVersion === 'string' && switchState.previousVersion.trim()
      ? switchState.previousVersion.trim()
      : undefined)
    ?? prevState.previousVersion;

  if (currentMissingOrDangling) {
    // Look first for an orphaned Windows `.current-prev-*` backup directory if `previousTarget` is absent.
    let backupPrevEntry = null;
    try {
      const backups = readdirSync(resolvedRoot).filter((name) => name.startsWith('.current-prev-'));
      if (backups.length > 0) backupPrevEntry = join(resolvedRoot, backups[0]);
    } catch {
      backupPrevEntry = null;
    }

    const resolvedPrev = candidatePrev ? resolve(candidatePrev) : null;
    if (resolvedPrev && resolvedPrev !== resolve(currentLink) && existsSync(resolvedPrev)) {
      if (currentDanglingSymlink) {
        try { unlinkSync(currentLink); } catch {}
      }
      const nonce = `${process.pid}-${randomBytes(4).toString('hex')}`;
      const tempRestore = join(resolvedRoot, `.current-next-${nonce}`);
      symlinkSync(resolvedPrev, tempRestore, platform === 'win32' ? 'junction' : 'dir');
      renameSync(tempRestore, currentLink);
      cleanupTransientCurrentEntries(resolvedRoot);
      writeSwitchStateRecord(resolvedRoot, {
        phase: 'recovered',
        recoveredFromPhase: switchState?.phase ?? 'missing_current',
        restoredTarget: resolvedPrev,
        previousTarget: resolvedPrev,
        previousVersion: prevVer ?? readPackageVersionSync(resolvedPrev) ?? null,
        recoveredAt: nowMs,
      });
      return {
        recovered: true,
        restoredTarget: resolvedPrev,
        ...(prevVer ? { previousVersion: prevVer } : {}),
      };
    }

    if (backupPrevEntry && existsSync(backupPrevEntry)) {
      if (currentDanglingSymlink) {
        try { unlinkSync(currentLink); } catch {}
      }
      renameSync(backupPrevEntry, currentLink);
      cleanupTransientCurrentEntries(resolvedRoot);
      const ptr = readCurrentPointerTarget(resolvedRoot);
      writeSwitchStateRecord(resolvedRoot, {
        phase: 'recovered',
        recoveredFromPhase: switchState?.phase ?? 'missing_current_backup',
        restoredTarget: ptr.targetPath ?? resolve(currentLink),
        recoveredAt: nowMs,
      });
      return {
        recovered: true,
        restoredTarget: ptr.targetPath ?? resolve(currentLink),
        ...(ptr.version ? { previousVersion: ptr.version } : {}),
      };
    }
  }

  if (options.rollbackUnconfirmed === true && switchState && (switchState.phase === 'switching' || switchState.phase === 'switched')) {
    const resolvedPrev = candidatePrev ? resolve(candidatePrev) : null;
    if (resolvedPrev && resolvedPrev !== resolve(currentLink) && existsSync(resolvedPrev)) {
      const nonce = `${process.pid}-${randomBytes(4).toString('hex')}`;
      const tempRestore = join(resolvedRoot, `.current-next-${nonce}`);
      symlinkSync(resolvedPrev, tempRestore, platform === 'win32' ? 'junction' : 'dir');
      if (platform === 'win32' && currentSt) {
        const backup = join(resolvedRoot, `.current-prev-${nonce}`);
        renameSync(currentLink, backup);
        renameSync(tempRestore, currentLink);
        rmSync(backup, { recursive: true, force: true });
      } else {
        renameSync(tempRestore, currentLink);
      }
      cleanupTransientCurrentEntries(resolvedRoot);
      writeSwitchStateRecord(resolvedRoot, {
        phase: 'recovered',
        recoveredFromPhase: switchState.phase,
        restoredTarget: resolvedPrev,
        previousTarget: resolvedPrev,
        previousVersion: prevVer ?? readPackageVersionSync(resolvedPrev) ?? null,
        recoveredAt: nowMs,
      });
      return {
        recovered: true,
        restoredTarget: resolvedPrev,
        ...(prevVer ? { previousVersion: prevVer } : {}),
      };
    }
  }

  cleanupTransientCurrentEntries(resolvedRoot);
  return { recovered: false };
}

export function switchDaemonRuntimeCurrentPointer(runtimeRoot, releaseDir, platform = process.platform, nowMs = Date.now()) {
  const resolvedRoot = resolve(runtimeRoot);
  const resolvedRelease = resolve(releaseDir);
  const currentLink = join(resolvedRoot, 'current');
  if (resolvedRelease === resolve(currentLink)) {
    throw new Error('daemon_runtime_invalid_self_target');
  }
  mkdirSync(resolvedRoot, { recursive: true });
  recoverInterruptedDaemonRuntimeSwitch(resolvedRoot, platform, { nowMs });

  const nonce = `${process.pid}-${randomBytes(4).toString('hex')}`;
  let existingSt = null;
  try {
    existingSt = lstatSync(currentLink);
  } catch {
    existingSt = null;
  }

  const prevVersion = existingSt ? readPackageVersionSync(currentLink) : undefined;
  let previousTarget;
  let previousWasRealDir = false;

  if (existingSt && existingSt.isSymbolicLink()) {
    const rawTarget = resolve(dirname(currentLink), readlinkSync(currentLink));
    if (rawTarget !== resolve(currentLink)) {
      previousTarget = rawTarget;
    }
  } else if (existingSt && existingSt.isDirectory()) {
    previousWasRealDir = true;
    previousTarget = choosePreservedRealDirDestination(resolvedRoot, resolvedRelease, prevVersion, nonce);
  }

  writeSwitchStateRecord(resolvedRoot, {
    phase: 'switching',
    targetRelease: resolvedRelease,
    previousTarget: previousTarget ?? null,
    previousVersion: prevVersion ?? null,
    previousWasRealDir,
    startedAt: nowMs,
  });

  if (previousTarget && previousTarget !== resolve(currentLink)) {
    writeFileAtomicSync(
      join(resolvedRoot, DAEMON_RUNTIME_PREVIOUS_STATE_FILE),
      JSON.stringify({
        previousTarget,
        previousVersion: prevVersion ?? null,
        switchedAt: nowMs,
      }, null, 2),
      'utf8',
    );
  } else {
    try {
      unlinkSync(join(resolvedRoot, DAEMON_RUNTIME_PREVIOUS_STATE_FILE));
    } catch {
      // ignore absent
    }
  }

  const tempLink = join(resolvedRoot, `.current-next-${nonce}`);
  symlinkSync(resolvedRelease, tempLink, platform === 'win32' ? 'junction' : 'dir');

  if (previousWasRealDir && previousTarget) {
    let movedRealDir = false;
    try {
      mkdirSync(dirname(previousTarget), { recursive: true });
      renameSync(currentLink, previousTarget);
      movedRealDir = true;
      renameSync(tempLink, currentLink);
    } catch (err) {
      rmSync(tempLink, { recursive: true, force: true });
      if (movedRealDir && !existsSync(currentLink) && existsSync(previousTarget)) {
        try {
          renameSync(previousTarget, currentLink);
        } catch {
          // best effort restore of real directory
        }
      }
      throw err;
    }
  } else if (platform === 'win32') {
    const backupLink = join(resolvedRoot, `.current-prev-${nonce}`);
    let movedExisting = false;
    try {
      if (existingSt) {
        renameSync(currentLink, backupLink);
        movedExisting = true;
      }
      renameSync(tempLink, currentLink);
      if (movedExisting) {
        rmSync(backupLink, { recursive: true, force: true });
      }
    } catch (err) {
      rmSync(tempLink, { recursive: true, force: true });
      if (movedExisting && !existsSync(currentLink) && existsSync(backupLink)) {
        try {
          renameSync(backupLink, currentLink);
        } catch {
          // best effort restore
        }
      }
      throw err;
    }
  } else {
    try {
      renameSync(tempLink, currentLink);
    } catch (err) {
      rmSync(tempLink, { recursive: true, force: true });
      throw err;
    }
  }

  writeSwitchStateRecord(resolvedRoot, {
    phase: 'switched',
    targetRelease: resolvedRelease,
    previousTarget: previousTarget ?? null,
    previousVersion: prevVersion ?? null,
    previousWasRealDir,
    switchedAt: nowMs,
  });

  return {
    currentLink,
    ...(previousTarget ? { previousTarget } : {}),
    ...(prevVersion ? { previousVersion: prevVersion } : {}),
    previousWasRealDir,
  };
}

export function rollbackDaemonRuntimeCurrentPointer(
  runtimeRoot,
  previousTarget,
  platform = process.platform,
  nowMs = Date.now(),
) {
  const resolvedRoot = resolve(runtimeRoot);
  const currentLink = resolve(join(resolvedRoot, 'current'));
  recoverInterruptedDaemonRuntimeSwitch(resolvedRoot, platform, { nowMs });
  const switchState = readJsonSafe(join(resolvedRoot, DAEMON_RUNTIME_SWITCH_STATE_FILE));
  const candidate =
    previousTarget
    ?? readPreviousStateFile(resolvedRoot).previousTarget
    ?? (switchState && typeof switchState.previousTarget === 'string' ? switchState.previousTarget : undefined);

  const resolvedPrev = candidate ? resolve(candidate) : undefined;
  if (resolvedPrev && resolvedPrev !== currentLink && existsSync(resolvedPrev)) {
    const prevVersion = readPackageVersionSync(resolvedPrev);
    switchDaemonRuntimeCurrentPointer(resolvedRoot, resolvedPrev, platform, nowMs);
    writeSwitchStateRecord(resolvedRoot, {
      phase: 'rolled_back',
      restoredTarget: resolvedPrev,
      previousVersion: prevVersion ?? null,
      rolledBackAt: nowMs,
    });
    return { restoredTarget: resolvedPrev };
  }

  try {
    if (lstatSync(currentLink)) {
      rmSync(currentLink, { recursive: true, force: true });
    }
  } catch {
    // already absent
  }
  try {
    unlinkSync(join(resolvedRoot, DAEMON_RUNTIME_PREVIOUS_STATE_FILE));
  } catch {
    // ignore
  }
  writeSwitchStateRecord(resolvedRoot, {
    phase: 'rolled_back',
    restoredTarget: null,
    rolledBackAt: nowMs,
  });
  return {};
}

export function pruneOldDaemonRuntimeReleases(runtimeRoot, keepTargets = []) {
  const releasesDir = join(resolve(runtimeRoot), 'releases');
  if (!existsSync(releasesDir)) return [];
  const keepSet = new Set();
  for (const target of keepTargets) {
    if (!target) continue;
    keepSet.add(resolve(target));
    try {
      keepSet.add(realpathSync(target));
    } catch {
      // ignore dangling path
    }
  }
  const removed = [];
  for (const name of readdirSync(releasesDir)) {
    const entryPath = join(releasesDir, name);
    const resolvedEntry = resolve(entryPath);
    if (name.startsWith(DAEMON_RUNTIME_STAGING_PREFIX) || !keepSet.has(resolvedEntry)) {
      rmSync(entryPath, { recursive: true, force: true });
      removed.push(entryPath);
    }
  }
  return removed;
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

const TRUSTED_DESCRIPTION_RE = /^(?:IM\.codes(?:\s+Coding)?\s+Daemon(?:\s+\([^)]+\))?|imcodes)$/iu;
const LAUNCHER_OR_CLI_EXEC_RE = /^("([^"]+)"|(\S+))\s+start(?:\s+--foreground)?$/u;
const NODE_EXEC_RE = /^("([^"]+)"|(\S+))\s+("([^"]+)"|(\S+))\s+start(?:\s+--foreground)?$/u;

function parseSystemdKeyValue(trimmedLine) {
  if (!trimmedLine || trimmedLine.startsWith('#') || trimmedLine.startsWith(';')) return null;
  const m = trimmedLine.match(/^([A-Za-z][A-Za-z0-9]*)\s*=\s*(.*)$/u);
  if (!m) return null;
  return { key: m[1], value: m[2].trim() };
}

function isManagedImcodesExecStartValue(value, trustedDescription) {
  if (!value) return false;
  const twoToken = value.match(LAUNCHER_OR_CLI_EXEC_RE);
  if (twoToken) {
    const prog = twoToken[2] ?? twoToken[3];
    return /(?:^|[/\\])imcodes-launch\.sh$/iu.test(prog) || /(?:^|[/\\])imcodes$/iu.test(prog);
  }
  const threeToken = value.match(NODE_EXEC_RE);
  if (!threeToken) return false;
  const bin = threeToken[2] ?? threeToken[3];
  const script = threeToken[5] ?? threeToken[6];
  if (!/(?:^|[/\\])node[^/\\]*$/iu.test(bin)) return false;
  if (/(?:^|[/\\])(?:\.imcodes|imcodes(?:-[^/\\]+)?)[/\\].*(?:index\.js|imcodes(?:\.js)?)$|(?:^|[/\\])imcodes(?:\.js)?$/iu.test(script)) {
    return true;
  }
  return trustedDescription && /(?:^|[/\\])dist[/\\]src[/\\]index\.js$/iu.test(script);
}

export function extractSystemdExecStart(content) {
  let section = '';
  let lastExecStart = null;
  for (const rawLine of String(content ?? '').split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const secMatch = trimmed.match(/^\[([^\]]+)\]$/u);
    if (secMatch) {
      section = secMatch[1];
      continue;
    }
    const kv = parseSystemdKeyValue(trimmed);
    if (kv && section === 'Service' && kv.key === 'ExecStart') {
      lastExecStart = kv.value;
    }
  }
  if (!lastExecStart) return null;
  const twoToken = lastExecStart.match(LAUNCHER_OR_CLI_EXEC_RE);
  if (twoToken) {
    return { program: twoToken[2] ?? twoToken[3], script: null };
  }
  const threeToken = lastExecStart.match(NODE_EXEC_RE);
  if (threeToken) {
    return { program: threeToken[2] ?? threeToken[3], script: threeToken[5] ?? threeToken[6] };
  }
  return null;
}

export function isManagedSystemdUnitContent(content) {
  let section = '';
  let hasServiceSection = false;
  let lastDescription;
  let lastType;
  let lastExecStart;
  let execStartCount = 0;
  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const secMatch = trimmed.match(/^\[([^\]]+)\]$/u);
    if (secMatch) {
      section = secMatch[1];
      if (section === 'Service') hasServiceSection = true;
      continue;
    }
    const kv = parseSystemdKeyValue(trimmed);
    if (!kv) continue;
    if (section === 'Unit' && kv.key === 'Description') {
      lastDescription = kv.value;
    } else if (section === 'Service' && kv.key === 'Type') {
      lastType = kv.value;
    } else if (section === 'Service' && kv.key === 'ExecStart') {
      execStartCount++;
      lastExecStart = kv.value;
    }
  }
  if (!hasServiceSection || execStartCount !== 1 || lastExecStart === undefined) return false;
  if (lastType !== undefined && lastType.toLowerCase() !== 'simple') return false;
  const trustedDescription = lastDescription !== undefined && TRUSTED_DESCRIPTION_RE.test(lastDescription);
  if (lastDescription !== undefined && !trustedDescription) return false;
  return isManagedImcodesExecStartValue(lastExecStart, trustedDescription);
}

export function updateSystemdExecStartContent(existingContent, newExecStart) {
  const eol = existingContent.includes('\r\n') ? '\r\n' : '\n';
  const lines = existingContent.split(/\r?\n/u);
  const hasServiceSection = lines.some((line) => line.trim() === '[Service]');
  if (!hasServiceSection) {
    let replaced = false;
    const nextLines = lines.map((line) => {
      const kv = parseSystemdKeyValue(line.trim());
      if (!replaced && kv?.key === 'ExecStart') {
        replaced = true;
        return `ExecStart=${newExecStart}`;
      }
      return line;
    });
    if (!replaced) {
      nextLines.push(`ExecStart=${newExecStart}`);
    }
    return nextLines.join(eol);
  }

  let inService = false;
  let replacedExec = false;
  let seenOomPolicy = false;
  const output = [];

  const flushServiceAdditions = () => {
    const additions = [];
    if (!replacedExec) {
      additions.push(`ExecStart=${newExecStart}`);
      replacedExec = true;
    }
    if (!seenOomPolicy) {
      additions.push('OOMPolicy=continue');
      seenOomPolicy = true;
    }
    if (additions.length === 0) return;
    let insertAt = output.length;
    while (insertAt > 0 && output[insertAt - 1].trim() === '') {
      insertAt--;
    }
    output.splice(insertAt, 0, ...additions);
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^\[[^\]]+\]$/u.test(trimmed)) {
      if (inService) {
        flushServiceAdditions();
      }
      inService = trimmed === '[Service]';
      output.push(rawLine);
      continue;
    }
    if (!inService) {
      output.push(rawLine);
      continue;
    }
    const kv = parseSystemdKeyValue(trimmed);
    if (!kv) {
      output.push(rawLine);
      continue;
    }
    if (kv.key === 'ExecStart') {
      if (!replacedExec) {
        replacedExec = true;
        output.push(`ExecStart=${newExecStart}`);
      }
      continue;
    }
    if (kv.key === 'OOMPolicy') {
      if (!seenOomPolicy) {
        seenOomPolicy = true;
        output.push('OOMPolicy=continue');
      }
      continue;
    }
    output.push(rawLine);
  }
  if (inService) {
    flushServiceAdditions();
  }
  return output.join(eol);
}

export function updateLaunchdProgramArgsPlist(existingXml, programArgs) {
  const arrayBody = programArgs.map((arg) => `    <string>${escapeXml(arg)}</string>`).join('\n');
  const replacement = `<key>ProgramArguments</key>\n  <array>\n${arrayBody}\n  </array>`;
  let updated = existingXml;
  const currentArray = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/u.exec(updated);
  if (currentArray) {
    const current = [...currentArray[1].matchAll(/<string>([\s\S]*?)<\/string>/gu)].map(match => match[1]);
    const sameArgs = current.length === programArgs.length
      && current.every((arg, index) => arg === escapeXml(programArgs[index]));
    if (!sameArgs) {
      updated = updated.replace(/<key>ProgramArguments<\/key>\s*<array>[\s\S]*?<\/array>/u, replacement);
    }
  } else if (/<dict>/u.test(updated)) {
    updated = updated.replace(/<dict>/u, `<dict>\n  ${replacement}`);
  } else {
    throw new Error('launchd_plist_missing_dict');
  }
  // Keep <key>Program</key> in sync with ProgramArguments[0] so launchd never invokes the old binary.
  if (programArgs.length > 0 && /<key>Program<\/key>\s*<string>[\s\S]*?<\/string>/u.test(updated)) {
    const escapedProgram = escapeXml(programArgs[0]);
    updated = updated.replace(
      /<key>Program<\/key>\s*<string>([\s\S]*?)<\/string>/u,
      `<key>Program</key>\n  <string>${escapedProgram}</string>`,
    );
  }
  return updated;
}

function unescapeXml(value) {
  return String(value ?? '')
    .replaceAll('&apos;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&');
}

export function extractWindowsTaskExec(xml) {
  const execMatch = /<Exec\b[^>]*>([\s\S]*?)<\/Exec>/iu.exec(String(xml ?? ''));
  if (!execMatch) return null;
  const body = execMatch[1];
  const cmdMatch = /<Command>([\s\S]*?)<\/Command>/iu.exec(body);
  if (!cmdMatch) return null;
  const argsMatch = /<Arguments>([\s\S]*?)<\/Arguments>/iu.exec(body);
  return {
    command: unescapeXml(cmdMatch[1].trim()),
    arguments: argsMatch ? unescapeXml(argsMatch[1].trim()) : '',
  };
}

export function updateWindowsTaskExecXml(existingXml, nextExec) {
  const xml = String(existingXml ?? '');
  const execRe = /(<Exec\b[^>]*>)([\s\S]*?)(<\/Exec>)/iu;
  const match = execRe.exec(xml);
  if (!match) {
    throw new Error('windows_task_xml_missing_exec');
  }
  const escapedCmd = escapeXml(nextExec.command);
  const escapedArgs = escapeXml(nextExec.arguments ?? '');
  let body = match[2];
  if (/<Command>[\s\S]*?<\/Command>/iu.test(body)) {
    body = body.replace(/<Command>[\s\S]*?<\/Command>/iu, `<Command>${escapedCmd}</Command>`);
  } else {
    throw new Error('windows_task_xml_missing_command');
  }
  if (/<Arguments>[\s\S]*?<\/Arguments>/iu.test(body)) {
    body = body.replace(/<Arguments>[\s\S]*?<\/Arguments>/iu, `<Arguments>${escapedArgs}</Arguments>`);
  } else {
    body = body.replace(
      /<Command>[\s\S]*?<\/Command>/iu,
      `<Command>${escapedCmd}</Command>\n      <Arguments>${escapedArgs}</Arguments>`,
    );
  }
  return xml.replace(execRe, `${match[1]}${body}${match[3]}`);
}

function encodeTaskXmlUtf16Le(xml) {
  const body = xml.replace(/^\uFEFF/u, '');
  const withDecl = body.replace(
    /^<\?xml\b[^>]*encoding=["'][^"']+["']/iu,
    (m) => m.replace(/encoding=["'][^"']+["']/iu, 'encoding="UTF-16"'),
  );
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(withDecl, 'utf16le')]);
}

function runSystemdDaemonReload() {
  try {
    spawnSync('systemctl', ['--user', 'daemon-reload'], {
      stdio: 'ignore',
      timeout: 10_000,
    });
  } catch {
    // ignore in environments without systemd dbus
  }
}

export function prepareServiceLaunchTarget(spec) {
  if (!spec || spec.kind === 'none') return null;

  const filePath = spec.filePath;
  let stat = null;
  try {
    stat = lstatSync(filePath);
  } catch {
    stat = null;
  }
  if (spec.kind === 'systemd' && stat?.isSymbolicLink()) {
    return null;
  }
  const existed = stat !== null;
  const previousBytesBase64 = existed ? readFileSync(filePath).toString('base64') : null;

  if (spec.kind === 'systemd') {
    if (!existed) {
      if (!spec.createIfMissing || !spec.defaultUnitContent) {
        return null;
      }
      const initialContent = updateSystemdExecStartContent(spec.defaultUnitContent, spec.execStart);
      writeFileAtomicSync(filePath, initialContent, 'utf8');
      runSystemdDaemonReload();
      return { kind: 'systemd', filePath, existed: false, previousBytesBase64: null };
    }
    const existingText = readFileSync(filePath, 'utf8');
    if (!isManagedSystemdUnitContent(existingText)) {
      return null;
    }
    const updatedText = updateSystemdExecStartContent(existingText, spec.execStart);
    if (updatedText === existingText) {
      return null;
    }
    writeFileAtomicSync(filePath, updatedText, 'utf8');
    runSystemdDaemonReload();
    return { kind: 'systemd', filePath, existed: true, previousBytesBase64 };
  }

  if (spec.kind === 'launchd') {
    if (!existed) {
      if (!spec.createIfMissing || !spec.defaultPlistContent) {
        return null;
      }
      writeFileAtomicSync(filePath, spec.defaultPlistContent, 'utf8');
      return { kind: 'launchd', filePath, existed: false, previousBytesBase64: null };
    }
    const existingBuf = readFileSync(filePath);
    const existingText = existingBuf.toString('utf8');
    if (existingText.trimStart().startsWith('<?xml') || existingText.includes('<plist')) {
      const updated = updateLaunchdProgramArgsPlist(existingText, spec.programArguments);
      if (updated === existingText) return null;
      writeFileAtomicSync(filePath, updated, 'utf8');
    } else {
      const current = execFileSync('plutil', ['-extract', 'ProgramArguments', 'json', '-o', '-', filePath], {
        encoding: 'utf8', timeout: 10_000,
      });
      let changed = false;
      if (JSON.stringify(JSON.parse(current)) !== JSON.stringify(spec.programArguments)) {
        execFileSync('plutil', ['-replace', 'ProgramArguments', '-json', JSON.stringify(spec.programArguments), filePath], {
          stdio: 'pipe',
          timeout: 10_000,
        });
        changed = true;
      }
      if (spec.programArguments.length > 0) {
        try {
          const currentProgram = execFileSync('plutil', ['-extract', 'Program', 'raw', '-o', '-', filePath], {
            encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'],
          }).trim();
          if (currentProgram !== spec.programArguments[0]) {
            execFileSync('plutil', ['-replace', 'Program', '-string', spec.programArguments[0], filePath], {
              stdio: 'pipe',
              timeout: 10_000,
            });
            changed = true;
          }
        } catch {
          // Program key absent in plist; nothing to sync.
        }
      }
      if (!changed) return null;
    }
    return { kind: 'launchd', filePath, existed: true, previousBytesBase64 };
  }

  if (spec.kind === 'windows_task_xml') {
    const taskName = spec.taskName;
    if (!taskName || typeof spec.existingXml !== 'string' || !spec.existingXml) return null;
    const updatedXml = updateWindowsTaskExecXml(spec.existingXml, {
      command: spec.command,
      arguments: spec.arguments ?? '',
    });
    if (updatedXml === spec.existingXml) return null;
    const restoreXmlPath = spec.filePath;
    const updatedXmlPath = `${restoreXmlPath}.next`;
    const schtasksExe = spec.schtasksExe || 'schtasks';
    const prevBuf = encodeTaskXmlUtf16Le(spec.existingXml);
    writeFileAtomicSync(updatedXmlPath, encodeTaskXmlUtf16Le(updatedXml));
    try {
      const res = spawnSync(schtasksExe, ['/Create', '/TN', taskName, '/XML', updatedXmlPath, '/F'], {
        stdio: 'pipe',
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15_000,
      });
      if (res.status !== 0) {
        throw new Error(`windows_task_update_failed:${(res.stderr || res.stdout || '').trim() || res.status}`);
      }
    } finally {
      try { unlinkSync(updatedXmlPath); } catch {}
    }
    return {
      kind: 'windows_task_xml',
      taskName,
      schtasksExe,
      filePath: restoreXmlPath,
      existed: true,
      previousBytesBase64: prevBuf.toString('base64'),
    };
  }

  if (spec.kind === 'windows_watchdog') {
    if (!existed && !spec.createIfMissing) {
      return null;
    }
    const nextContent = spec.watchdogContent;
    if (typeof nextContent !== 'string' || !nextContent) return null;
    if (existed) {
      const prevText = readFileSync(filePath, 'utf8');
      if (prevText === nextContent) return null;
    }
    // Always write BOM-free UTF-8 for cmd.exe
    writeFileAtomicSync(filePath, nextContent, 'utf8');
    return { kind: 'windows_watchdog', filePath, existed, previousBytesBase64 };
  }

  return null;
}

export function restoreServiceLaunchTarget(backup) {
  if (!backup || !backup.filePath) return false;
  try {
    if (backup.kind === 'windows_task_xml') {
      if (!backup.taskName || typeof backup.previousBytesBase64 !== 'string') return false;
      writeFileAtomicSync(backup.filePath, Buffer.from(backup.previousBytesBase64, 'base64'));
      const res = spawnSync(backup.schtasksExe || 'schtasks', ['/Create', '/TN', backup.taskName, '/XML', backup.filePath, '/F'], {
        stdio: 'pipe',
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15_000,
      });
      try { unlinkSync(backup.filePath); } catch {}
      return res.status === 0;
    }
    if (backup.existed && typeof backup.previousBytesBase64 === 'string') {
      writeFileAtomicSync(backup.filePath, Buffer.from(backup.previousBytesBase64, 'base64'));
    } else if (!backup.existed && existsSync(backup.filePath)) {
      unlinkSync(backup.filePath);
    }
    if (backup.kind === 'systemd') {
      runSystemdDaemonReload();
    }
    return true;
  } catch {
    return false;
  }
}

function spawnDetachedForegroundDaemon({ nodePath, entryPath, executable, args, stateDir, platform }) {
  mkdirSync(resolve(stateDir), { recursive: true });
  const logFile = join(resolve(stateDir), 'daemon.log');
  const logFd = openSync(logFile, 'a');
  const spawnBin = executable || nodePath;
  const spawnArgs = Array.isArray(args)
    ? args
    : (entryPath ? [entryPath, 'start', '--foreground'] : ['start', '--foreground']);
  try {
    const child = spawn(spawnBin, spawnArgs, {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: platform === 'win32',
      env: {
        ...process.env,
        IMCODES_HOME: resolve(stateDir),
      },
    });
    child.unref();
    return child.pid ?? null;
  } finally {
    try { closeSync(logFd); } catch {}
  }
}

export function restartDaemonService(spec) {
  const {
    platform = process.platform,
    stateDir,
    nodePath,
    entryPath,
    executable,
    args,
    systemdUnitPath,
    systemdUnitName,
    launchAgentPath,
    windowsTask,
    vbsPath,
    restartCommand,
    oldIdentity,
    wasRunning = Boolean(oldIdentity),
    log = () => {},
  } = spec;
  const spawnBin = executable || nodePath;
  const canDetachedSpawn = Boolean(wasRunning && spawnBin && (Array.isArray(args) || entryPath));

  if (restartCommand) {
    const res = spawnSync('/bin/bash', ['-lc', restartCommand], { stdio: 'pipe', encoding: 'utf8' });
    if (res.status !== 0) {
      log(`restart stderr: ${(res.stderr || '').trim()}`);
      return { ok: false, mode: 'custom_command' };
    }
    return { ok: true, mode: 'custom_command' };
  }

  if (platform === 'linux') {
    if (systemdUnitPath && existsSync(systemdUnitPath)) {
      const unitName = systemdUnitName || basename(systemdUnitPath);
      const res = spawnSync('systemctl', ['--user', 'restart', unitName], { stdio: 'pipe', encoding: 'utf8' });
      if (res.status === 0) {
        return { ok: true, mode: 'systemd' };
      }
      log(`systemctl restart failed (${res.status}): ${(res.stderr || '').trim()}`);
      return { ok: false, mode: 'systemd' };
    }
    if (oldIdentity) {
      stopVerifiedDaemon(oldIdentity, { platform });
    }
    if (canDetachedSpawn) {
      const spawnedPid = spawnDetachedForegroundDaemon({ nodePath, entryPath, executable, args, stateDir, platform });
      return { ok: Boolean(spawnedPid), mode: 'detached_spawn', spawnedPid };
    }
    return { ok: true, mode: 'noop_stopped' };
  }

  if (platform === 'darwin') {
    if (launchAgentPath && existsSync(launchAgentPath)) {
      spawnSync('launchctl', ['unload', launchAgentPath], { stdio: 'pipe', encoding: 'utf8' });
      if (oldIdentity) {
        stopVerifiedDaemon(oldIdentity, { platform, graceMs: 3_000 });
      }
      const res = spawnSync('launchctl', ['load', launchAgentPath], { stdio: 'pipe', encoding: 'utf8' });
      if (res.status !== 0) {
        log(`launchctl load failed (${res.status}): ${(res.stderr || '').trim()}`);
        return { ok: false, mode: 'launchd' };
      }
      return { ok: true, mode: 'launchd' };
    }
    if (oldIdentity) {
      stopVerifiedDaemon(oldIdentity, { platform });
    }
    if (canDetachedSpawn) {
      const spawnedPid = spawnDetachedForegroundDaemon({ nodePath, entryPath, executable, args, stateDir, platform });
      return { ok: Boolean(spawnedPid), mode: 'detached_spawn', spawnedPid };
    }
    return { ok: true, mode: 'noop_stopped' };
  }

  if (platform === 'win32') {
    const resolvedState = resolve(stateDir);
    const transientLockPath = join(resolvedState, WINDOWS_TRANSIENT_UPGRADE_LOCK_FILE);
    let createdTransientLock = false;
    try {
      mkdirSync(resolvedState, { recursive: true });
      writeFileSync(transientLockPath, `${process.pid}\n`, 'utf8');
      createdTransientLock = true;
      if (oldIdentity) {
        stopVerifiedDaemon(oldIdentity, { platform });
      }
    } finally {
      if (createdTransientLock) {
        try { unlinkSync(transientLockPath); } catch {}
      }
    }

    if (windowsTask) {
      const taskRes = spawnSync('schtasks', ['/Run', '/TN', windowsTask], {
        stdio: 'pipe',
        encoding: 'utf8',
        windowsHide: true,
      });
      if (taskRes.status === 0) {
        return { ok: true, mode: 'windows_schtasks' };
      }
      log(`schtasks /Run failed (${taskRes.status}): ${(taskRes.stderr || '').trim()}`);
    }
    if (vbsPath && existsSync(vbsPath)) {
      const child = spawn('wscript.exe', [vbsPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      return { ok: true, mode: 'windows_vbs', spawnedPid: child.pid ?? null };
    }
    if (canDetachedSpawn) {
      const spawnedPid = spawnDetachedForegroundDaemon({ nodePath, entryPath, executable, args, stateDir, platform });
      return { ok: Boolean(spawnedPid), mode: 'detached_spawn', spawnedPid };
    }
    return { ok: true, mode: 'noop_stopped' };
  }

  return { ok: false, mode: 'unsupported' };
}

export function waitForHealthyTargetDaemon({
  stateDir,
  expectedVersion,
  oldIdentity,
  restartBeganAtMs,
  platform = process.platform,
  timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
  settleMs = DEFAULT_SETTLE_MS,
}) {
  const resolvedState = resolve(stateDir);
  const deadline = Date.now() + timeoutMs;
  let lastReason = 'no_live_daemon_detected';

  while (Date.now() < deadline) {
    const identity = readVerifiedDaemonIdentity(resolvedState, platform);
    if (!identity) {
      lastReason = 'daemon_pid_missing_or_dead';
      sleepSync(250);
      continue;
    }

    const samePid = Boolean(oldIdentity && identity.pid === oldIdentity.pid);
    const sameStartToken = Boolean(
      oldIdentity?.startToken
      && identity.startToken
      && oldIdentity.startToken === identity.startToken,
    );
    if (samePid && (!oldIdentity?.startToken || !identity.startToken || sameStartToken)) {
      lastReason = 'daemon_still_old_process';
      sleepSync(250);
      continue;
    }

    const runtimeStatus = readJsonSafe(join(resolvedState, 'daemon-runtime.json'));
    if (!runtimeStatus || typeof runtimeStatus !== 'object') {
      lastReason = 'missing_daemon_runtime_json';
      sleepSync(250);
      continue;
    }
    if (runtimeStatus.pid !== identity.pid) {
      lastReason = `daemon_runtime_pid_mismatch:${runtimeStatus.pid}_vs_${identity.pid}`;
      sleepSync(250);
      continue;
    }
    const versionOk = expectedVersion
      ? typeof runtimeStatus.version === 'string' && versionsMatch(runtimeStatus.version, expectedVersion)
      : typeof runtimeStatus.version === 'string' && runtimeStatus.version.trim().length > 0;
    if (!versionOk) {
      lastReason = `daemon_runtime_version_mismatch:expected_${expectedVersion}_got_${String(runtimeStatus.version)}`;
      sleepSync(250);
      continue;
    }
    if (typeof runtimeStatus.startedAt !== 'number' || runtimeStatus.startedAt < restartBeganAtMs - 2_000) {
      lastReason = 'daemon_runtime_stale_startedAt';
      sleepSync(250);
      continue;
    }

    // Settle check: daemon must stay alive and keep matching identity/version.
    sleepSync(settleMs);
    const settled = readVerifiedDaemonIdentity(resolvedState, platform);
    const settledStatus = readJsonSafe(join(resolvedState, 'daemon-runtime.json'));
    const settledVersionOk = expectedVersion
      ? settledStatus && versionsMatch(settledStatus.version, expectedVersion)
      : Boolean(settledStatus && typeof settledStatus.version === 'string' && settledStatus.version.trim().length > 0);
    if (
      settled
      && settled.pid === identity.pid
      && Boolean(identity.startToken && settled.startToken && settled.startToken === identity.startToken)
      && settledStatus
      && settledStatus.pid === settled.pid
      && settledVersionOk
    ) {
      return {
        pid: settled.pid,
        version: settledStatus.version,
        startToken: settled.startToken,
      };
    }
    lastReason = 'daemon_exited_during_settle_window';
  }

  throw new Error(`post_restart_health_check_failed:${lastReason}`);
}

export function runDetachedSwitchTransaction(cfg) {
  const log = (msg) => {
    if (!cfg?.logFile) return;
    try {
      appendFileSync(cfg.logFile, `[${new Date().toISOString()}] ${msg}\n`);
    } catch {
      // ignore log write failures
    }
  };

  const stateDir = resolve(cfg.stateDir);
  const resolvedRoot = resolve(cfg.runtimeRoot);
  if (cfg && cfg.envOverrides && typeof cfg.envOverrides === 'object') {
    for (const [k, v] of Object.entries(cfg.envOverrides)) {
      if (typeof v === 'string' && v.length > 0) {
        process.env[k] = v;
      }
    }
  }
  const writeSwitchResult = (payload) => {
    if (!cfg?.resultFile) return;
    try {
      writeFileAtomicSync(cfg.resultFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    } catch {
      // best effort
    }
  };
  let ownedToken = cfg.lockOwnerToken || null;
  let launchBackup = null;
  let switched = false;
  let oldIdentity = null;
  let effectivePreviousTarget = cfg.previousTarget || null;
  let effectivePreviousVersion = cfg.previousVersion || null;
  let txResultPayload = { status: 'failed', error: 'unknown_termination', finishedAt: Date.now() };
  let lockOwnedByRunner = false;

  const restoreAll = (oldIdentityForRollback) => {
    const rollbackBeganAtMs = Date.now();
    const preRbIdentity = readVerifiedDaemonIdentity(stateDir, cfg.platform);
    try {
      log(`rolling back current -> ${effectivePreviousTarget || 'system/default fallback'}`);
      rollbackDaemonRuntimeCurrentPointer(cfg.runtimeRoot, effectivePreviousTarget || undefined, cfg.platform);
    } catch (rbErr) {
      log(`pointer rollback failed: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
    }
    const hadLaunchBackup = Boolean(launchBackup);
    let launchRestored = true;
    if (launchBackup) {
      launchRestored = restoreServiceLaunchTarget(launchBackup);
      if (!launchRestored) {
        log(`launch target rollback failed: ${launchBackup.filePath}`);
      }
      launchBackup = null;
    }

    const explicitPrevProc = cfg.previousProcess && typeof cfg.previousProcess.executable === 'string' && cfg.previousProcess.executable
      ? cfg.previousProcess
      : null;
    const candidatePrevNode = effectivePreviousTarget
      ? join(effectivePreviousTarget, cfg.platform === 'win32' ? 'node.exe' : join('bin', 'node'))
      : null;
    const candidatePrevEntry = effectivePreviousTarget
      ? join(effectivePreviousTarget, 'package', 'dist', 'src', 'index.js')
      : null;
    const prevNode = explicitPrevProc
      ? undefined
      : (candidatePrevNode && existsSync(candidatePrevNode)
        ? candidatePrevNode
        : (cfg.previousNodePath ?? candidatePrevNode ?? undefined));
    const prevEntry = explicitPrevProc
      ? undefined
      : (candidatePrevEntry && existsSync(candidatePrevEntry)
        ? candidatePrevEntry
        : (cfg.previousEntryPath ?? candidatePrevEntry ?? undefined));
    const expectedRollbackVersion = explicitPrevProc?.version ?? effectivePreviousVersion ?? undefined;
    const rbOldIdentity = preRbIdentity ?? oldIdentityForRollback;
    const wasRunningBeforeRollback = cfg.wasRunning !== false || Boolean(rbOldIdentity) || hadLaunchBackup;

    const rbRestartRes = restartDaemonService({
      platform: cfg.platform,
      stateDir,
      nodePath: prevNode,
      entryPath: prevEntry,
      ...(explicitPrevProc ? { executable: explicitPrevProc.executable, args: explicitPrevProc.args } : {}),
      systemdUnitPath: cfg.systemdUnitPath,
      systemdUnitName: cfg.systemdUnitName,
      launchAgentPath: cfg.launchAgentPath,
      windowsTask: cfg.windowsTask,
      vbsPath: cfg.vbsPath,
      restartCommand: cfg.rollbackRestartCommand ?? cfg.restartCommand,
      oldIdentity: rbOldIdentity,
      wasRunning: wasRunningBeforeRollback,
      log,
    });

    if (!launchRestored) {
      writeSwitchStateRecord(resolvedRoot, {
        phase: 'rollback_failed',
        restoredTarget: effectivePreviousTarget,
        previousVersion: expectedRollbackVersion ?? null,
        error: 'service_launch_target_restore_failed',
        failedAt: Date.now(),
      });
      return false;
    }

    if (!rbRestartRes.ok) {
      log(`rollback restart failed: ${rbRestartRes.mode}`);
      writeSwitchStateRecord(resolvedRoot, {
        phase: 'rollback_failed',
        restoredTarget: effectivePreviousTarget,
        previousVersion: expectedRollbackVersion ?? null,
        error: `daemon_rollback_restart_failed:${rbRestartRes.mode}`,
        failedAt: Date.now(),
      });
      return false;
    }

    if (wasRunningBeforeRollback || rbRestartRes.mode !== 'noop_stopped') {
      try {
        const rbHealth = waitForHealthyTargetDaemon({
          stateDir,
          expectedVersion: expectedRollbackVersion,
          oldIdentity: rbOldIdentity,
          restartBeganAtMs: rollbackBeganAtMs,
          platform: cfg.platform,
          timeoutMs: cfg.healthCheckTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
          settleMs: cfg.settleMs ?? DEFAULT_SETTLE_MS,
        });
        log(`rollback health verified: pid=${rbHealth.pid} version=${rbHealth.version}`);
        writeSwitchStateRecord(resolvedRoot, {
          phase: 'rolled_back',
          restoredTarget: effectivePreviousTarget,
          previousVersion: rbHealth.version,
          pid: rbHealth.pid,
          rolledBackAt: Date.now(),
        });
        return true;
      } catch (rbHealthErr) {
        const msg = rbHealthErr instanceof Error ? rbHealthErr.message : String(rbHealthErr);
        log(`rollback health check failed: ${msg}`);
        writeSwitchStateRecord(resolvedRoot, {
          phase: 'rollback_failed',
          restoredTarget: effectivePreviousTarget,
          previousVersion: expectedRollbackVersion ?? null,
          error: msg,
          failedAt: Date.now(),
        });
        return false;
      }
    }

    return true;
  };

  try {
    if (ownedToken) {
      claimHandoffRuntimeUpgradeLock(stateDir, ownedToken, {
        mode: 'detached_runner',
        expectedRunnerId: cfg.handoffRunnerId,
        handoffDecisionFile: cfg.handoffDecisionFile,
      });
      lockOwnedByRunner = true;
    } else {
      if (cfg.handoffDecisionFile) {
        const fence = tryFenceHandoffDecision(cfg.handoffDecisionFile, {
          decision: 'claimed',
          runnerId: cfg.handoffRunnerId ?? null,
          pid: process.pid,
          decidedAt: Date.now(),
        });
        const ownClaim = Boolean(
          !fence.won
          && fence.record?.decision === 'claimed'
          && fence.record.pid === process.pid,
        );
        if (!fence.won && !ownClaim) {
          throw new Error(`daemon_runtime_upgrade_lock_handoff_cancelled:${fence.record?.decision ?? 'unknown'}`);
        }
      }
      const acquired = acquireRuntimeUpgradeLock(stateDir, {
        mode: 'detached_runner',
        holder: 'detached_runner',
        waitMs: 5_000,
      });
      ownedToken = acquired.ownerToken;
      lockOwnedByRunner = true;
    }

    recoverInterruptedDaemonRuntimeSwitch(cfg.runtimeRoot, cfg.platform);
    oldIdentity = readVerifiedDaemonIdentity(stateDir, cfg.platform);
    if (!effectivePreviousVersion) {
      const ptrBefore = readCurrentPointerTarget(cfg.runtimeRoot);
      effectivePreviousVersion = ptrBefore.version ?? oldIdentity?.version ?? null;
    }

    log(`switching current -> ${cfg.stagedReleaseDir}`);
    const switchRes = switchDaemonRuntimeCurrentPointer(cfg.runtimeRoot, cfg.stagedReleaseDir, cfg.platform);
    switched = true;

    const prevStateFile = readPreviousStateFile(cfg.runtimeRoot);
    effectivePreviousTarget = switchRes.previousTarget ?? effectivePreviousTarget ?? prevStateFile.previousTarget ?? null;
    effectivePreviousVersion = switchRes.previousVersion ?? effectivePreviousVersion ?? prevStateFile.previousVersion ?? null;

    if (cfg.launchTargetSpec) {
      launchBackup = prepareServiceLaunchTarget(cfg.launchTargetSpec);
    }

    const restartBeganAtMs = Date.now();
    const restartRes = restartDaemonService({
      platform: cfg.platform,
      stateDir,
      nodePath: cfg.targetNodePath,
      entryPath: cfg.targetEntryPath,
      systemdUnitPath: cfg.systemdUnitPath,
      systemdUnitName: cfg.systemdUnitName,
      launchAgentPath: cfg.launchAgentPath,
      windowsTask: cfg.windowsTask,
      vbsPath: cfg.vbsPath,
      restartCommand: cfg.restartCommand,
      oldIdentity,
      wasRunning: cfg.wasRunning !== false,
      log,
    });

    if (!restartRes.ok) {
      throw new Error(`daemon_restart_failed:${restartRes.mode}`);
    }

    let health = null;
    if (cfg.wasRunning !== false || restartRes.mode !== 'noop_stopped') {
      health = waitForHealthyTargetDaemon({
        stateDir,
        expectedVersion: cfg.targetVersion,
        oldIdentity,
        restartBeganAtMs,
        platform: cfg.platform,
        timeoutMs: cfg.healthCheckTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
        settleMs: cfg.settleMs ?? DEFAULT_SETTLE_MS,
      });
      log(`post-restart health passed: pid=${health.pid} version=${health.version}`);
    } else {
      log(`post-restart health check skipped (daemon stopped and mode=${restartRes.mode})`);
    }
    writeUpgradeCooldownSentinel(stateDir);
    writeSwitchStateRecord(resolvedRoot, {
      phase: 'completed',
      targetRelease: resolve(cfg.stagedReleaseDir),
      targetVersion: cfg.targetVersion,
      previousTarget: effectivePreviousTarget,
      previousVersion: effectivePreviousVersion,
      pid: health?.pid ?? null,
      completedAt: Date.now(),
    });

    const keepTargets = Array.isArray(cfg.keepTargets) ? [...cfg.keepTargets] : [];
    const cur = readCurrentPointerTarget(cfg.runtimeRoot);
    if (cur.targetPath) keepTargets.push(cur.targetPath);
    if (effectivePreviousTarget) keepTargets.push(effectivePreviousTarget);
    const persistedPrev = readPreviousStateFile(cfg.runtimeRoot).previousTarget;
    if (persistedPrev) keepTargets.push(persistedPrev);
    pruneOldDaemonRuntimeReleases(cfg.runtimeRoot, keepTargets);

    txResultPayload = {
      status: 'ok',
      targetVersion: cfg.targetVersion,
      pid: health?.pid ?? null,
      completedAt: Date.now(),
    };
    return true;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    log(`switch transaction failed: ${err && err.stack ? err.stack : errMsg}`);
    let rolledBackOk = false;
    if (switched) {
      rolledBackOk = restoreAll(oldIdentity);
    } else if (launchBackup) {
      restoreServiceLaunchTarget(launchBackup);
    }
    txResultPayload = {
      status: rolledBackOk ? 'rolled_back' : 'failed',
      error: errMsg,
      finishedAt: Date.now(),
    };
    return false;
  } finally {
    if (lockOwnedByRunner) {
      releaseRuntimeUpgradeLock(stateDir, ownedToken, {
        expectedHolder: 'detached_runner',
        expectedPid: process.pid,
        expectedRunnerId: cfg.handoffRunnerId,
      });
    }
    writeSwitchResult(txResultPayload);
    if (lockOwnedByRunner) {
      if (cfg?.transientTaskXmlPath) {
        try { unlinkSync(cfg.transientTaskXmlPath); } catch {}
      }
      if (cfg?.transientWindowsTask) {
        try {
          spawnSync(cfg.schtasksExe || 'schtasks', ['/Delete', '/TN', cfg.transientWindowsTask, '/F'], {
            stdio: 'ignore',
            windowsHide: true,
            timeout: 10_000,
          });
        } catch {
          // best effort cleanup of one-shot Windows switch task
        }
      }
      if (cfg?.transientLaunchAgentPlist) {
        try { unlinkSync(cfg.transientLaunchAgentPlist); } catch {}
      }
      if (cfg?.transientLaunchAgentDomain && cfg?.transientLaunchAgentLabel) {
        try {
          const cleanupChild = spawn(
            '/bin/sh',
            ['-c', 'sleep 1; launchctl bootout "$1" >/dev/null 2>&1 || true', 'imcodes-switch-cleanup', `${cfg.transientLaunchAgentDomain}/${cfg.transientLaunchAgentLabel}`],
            { detached: true, stdio: 'ignore' },
          );
          cleanupChild.unref();
        } catch {
          // best effort cleanup of transient launchd job
        }
      }
    }
  }
}
