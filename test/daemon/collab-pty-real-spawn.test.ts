import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SqliteCollabSeenStore,
  deliverInboundCollabPayload,
  resetCollabInboundStateForTests,
} from '../../src/daemon/collab-inbound.js';
import { clearAllResend } from '../../src/daemon/transport-resend-queue.js';
import { timelineStore } from '../../src/daemon/timeline-store.js';
import { flushStore, removeSession, upsertSession } from '../../src/store/session-store.js';
import type { CollabDeliverPayload } from '../../shared/cross-server-collab.js';

function writeExecutableScript(path: string, body: string): void {
  writeFileSync(path, body, { encoding: 'utf8', mode: 0o755 });
  chmodSync(path, 0o755);
}

describe.skipIf(process.platform === 'win32')(
  'cross-server collab Option A real OS subprocess ENOENT rollback and retry uncertainty',
  () => {
    const tempDirs: string[] = [];
    const createdSessions: string[] = [];
    const originalPath = process.env.PATH;
    const originalImcodesHome = process.env.IMCODES_HOME;

    afterEach(async () => {
      resetCollabInboundStateForTests();
      clearAllResend();
      for (const s of createdSessions.splice(0)) {
        removeSession(s);
      }
      await timelineStore.flushAll(5_000);
      await flushStore();
      if (originalPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = originalPath;
      }
      if (originalImcodesHome === undefined) {
        delete process.env.IMCODES_HOME;
      } else {
        process.env.IMCODES_HOME = originalImcodesHome;
      }
      for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });

    it('rolls back SQLite claim on real ENOENT after list-sessions or load-buffer, delivers once on recovery, and preserves uncertainty across retries', async () => {
      const tempRoot = mkdtempSync(join(tmpdir(), 'imcodes-collab-real-spawn-'));
      tempDirs.push(tempRoot);
      const binDir = join(tempRoot, 'bin');
      const emptyFallbackDir = join(tempRoot, 'empty');
      const homeDir = join(tempRoot, 'home');
      const writeLog = join(tempRoot, 'tmux-writes.log');
      const tmuxBin = join(binDir, 'tmux');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(emptyFallbackDir, { recursive: true });
      mkdirSync(homeDir, { recursive: true });

      process.env.IMCODES_HOME = homeDir;
      // Exclude /bin and /usr/bin: on usrmerge Linux (/bin -> /usr/bin), /bin/tmux exists and
      // shadows the missing-binary ENOENT case once binDir/tmux unlinks itself; test scripts use
      // explicit #!/bin/sh and /bin/rm absolute paths so they need nothing from system PATH.
      process.env.PATH = `${binDir}:${emptyFallbackDir}`;

      const sessionName = `deck_real_spawn_${Date.now()}`;
      const shellSession = `deck_real_paste_${Date.now()}`;
      createdSessions.push(sessionName, shellSession);
      upsertSession({
        name: sessionName,
        projectName: 'codedeck',
        role: 'brain',
        agentType: 'claude-code',
        runtimeType: 'process',
        state: 'idle',
        projectDir: homeDir,
        restarts: 0,
        restartTimestamps: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      upsertSession({
        name: shellSession,
        projectName: 'codedeck',
        role: 'brain',
        agentType: 'shell',
        runtimeType: 'process',
        state: 'idle',
        projectDir: homeDir,
        restarts: 0,
        restartTimestamps: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      await flushStore();

      const store = new SqliteCollabSeenStore(join(homeDir, 'collab-real-spawn.sqlite'));

      try {
        // Case 1: list-sessions succeeds, unlinks fake tmux -> real OS spawn ENOENT on send-keys ->
        // rolls back claim, 0 writes, 0 ACKs; restoring tmux delivers exactly once & deduplicates replay.
        writeExecutableScript(tmuxBin, `#!/bin/sh
cmd="$1"
if [ "$cmd" = "list-sessions" ]; then
  /bin/rm -f "$0"
  exit 0
fi
if [ "$cmd" = "send-keys" ]; then
  printf '%s\\n' "$*" >> "${writeLog}"
  exit 0
fi
exit 0
`);

        const payload1: CollabDeliverPayload = {
          messageId: 'msg-real-enoent-sendkeys',
          correlationId: 'corr-real-enoent-sendkeys',
          replyToMessageId: null,
          fromServerId: 'srv-src',
          fromServerName: 'src',
          fromSession: 'deck_src_brain',
          fromProject: 'codedeck',
          toServerId: 'srv-tgt',
          toSession: sessionName,
          toProject: 'codedeck',
          body: 'Real ENOENT test',
          createdAt: 100,
          expiresAt: Date.now() + 60_000,
        };
        const acks1: string[] = [];
        await expect(deliverInboundCollabPayload(payload1, {
          seenStore: store,
          sendWsAck: (id) => { acks1.push(id); return true; },
        })).rejects.toThrow(/ENOENT/);
        expect(store.has('msg-real-enoent-sendkeys')).toBe(false);
        expect(acks1).toHaveLength(0);
        expect(() => readFileSync(writeLog, 'utf8')).toThrow();

        // Restore working tmux script -> replay delivers exactly once and commits claim + ACK:
        writeExecutableScript(tmuxBin, `#!/bin/sh
cmd="$1"
if [ "$cmd" = "send-keys" ]; then
  case " $* " in
    *" -l "*) printf 'send-keys\\n' >> "${writeLog}" ;;
  esac
fi
exit 0
`);
        const recovered1 = await deliverInboundCollabPayload(payload1, {
          seenStore: store,
          sendWsAck: (id) => { acks1.push(id); return true; },
        });
        expect(recovered1).toBe('delivered');
        expect(store.has('msg-real-enoent-sendkeys')).toBe(true);
        expect(acks1).toEqual(['msg-real-enoent-sendkeys']);
        expect(readFileSync(writeLog, 'utf8').trim().split('\n')).toHaveLength(1);

        const dup1 = await deliverInboundCollabPayload(payload1, {
          seenStore: store,
          sendWsAck: (id) => { acks1.push(id); return true; },
        });
        expect(dup1).toBe('deduplicated');
        expect(readFileSync(writeLog, 'utf8').trim().split('\n')).toHaveLength(1);

        // Case 2: tmuxPasteBuffer -> load-buffer succeeds and unlinks tmux before paste-buffer ->
        // real OS ENOENT on paste-buffer -> 0 paste writes, rollback, then exact-1 delivery on recovery:
        writeExecutableScript(tmuxBin, `#!/bin/sh
cmd="$1"
if [ "$cmd" = "load-buffer" ]; then
  /bin/rm -f "$0"
  exit 0
fi
if [ "$cmd" = "paste-buffer" ]; then
  printf 'paste-buffer\\n' >> "${writeLog}"
  exit 0
fi
exit 0
`);
        const payload2: CollabDeliverPayload = {
          ...payload1,
          messageId: 'msg-real-enoent-paste',
          correlationId: 'corr-real-enoent-paste',
          toSession: shellSession,
          body: `Multiline\n${'y'.repeat(250)}`,
        };
        const acks2: string[] = [];
        await expect(deliverInboundCollabPayload(payload2, {
          seenStore: store,
          sendWsAck: (id) => { acks2.push(id); return true; },
        })).rejects.toThrow(/ENOENT/);
        expect(store.has('msg-real-enoent-paste')).toBe(false);
        expect(acks2).toHaveLength(0);
        expect(readFileSync(writeLog, 'utf8').trim().split('\n')).toHaveLength(1);

        writeExecutableScript(tmuxBin, `#!/bin/sh
cmd="$1"
if [ "$cmd" = "paste-buffer" ]; then
  printf 'paste-buffer\\n' >> "${writeLog}"
fi
exit 0
`);
        const recovered2 = await deliverInboundCollabPayload(payload2, {
          seenStore: store,
          sendWsAck: (id) => { acks2.push(id); return true; },
        });
        expect(recovered2).toBe('delivered');
        expect(store.has('msg-real-enoent-paste')).toBe(true);
        expect(acks2).toEqual(['msg-real-enoent-paste']);
        expect(readFileSync(writeLog, 'utf8').trim().split('\n')).toHaveLength(2);

        // Case 3: Retry uncertainty preserved across internal tmuxRunSpawn retries:
        // Attempt 0 actually spawns tmux (writes marker, prints recoverable error, unlinks itself, exits 1),
        // Attempt 1 hits ENOENT. Claim MUST NOT roll back because Attempt 0 spawned!
        writeExecutableScript(tmuxBin, `#!/bin/sh
cmd="$1"
if [ "$cmd" = "send-keys" ]; then
  printf 'uncertain-attempt-0\\n' >> "${writeLog}"
  echo "error connecting to /tmp/fake-tmux/default" >&2
  /bin/rm -f "$0"
  exit 1
fi
exit 0
`);
        const payload3: CollabDeliverPayload = {
          ...payload1,
          messageId: 'msg-real-retry-uncertain',
          correlationId: 'corr-real-retry-uncertain',
          body: 'Uncertain retry payload',
        };
        const acks3: string[] = [];
        const outcome3 = await deliverInboundCollabPayload(payload3, {
          seenStore: store,
          sendWsAck: (id) => { acks3.push(id); return true; },
        });
        expect(outcome3).toBe('delivered');
        expect(store.has('msg-real-retry-uncertain')).toBe(true);
        expect(acks3).toEqual(['msg-real-retry-uncertain']);

        // Restore working tmux -> replay MUST deduplicate with 0 extra writes!
        writeExecutableScript(tmuxBin, `#!/bin/sh
cmd="$1"
if [ "$cmd" = "send-keys" ]; then
  printf 'unexpected-replay\\n' >> "${writeLog}"
fi
exit 0
`);
        const dup3 = await deliverInboundCollabPayload(payload3, {
          seenStore: store,
          sendWsAck: (id) => { acks3.push(id); return true; },
        });
        expect(dup3).toBe('deduplicated');
        const logLines = readFileSync(writeLog, 'utf8').trim().split('\n');
        expect(logLines).toEqual(['send-keys', 'paste-buffer', 'uncertain-attempt-0']);
      } finally {
        store.close();
      }
    });
  },
);
