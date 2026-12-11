import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BoundedReplayBuffer, RustPtyHost } from '../../src/daemon/rust-pty-host.js';
import { shellHistoryEnv } from '../../src/agent/shell-history.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const binName = process.platform === 'win32' ? 'imcodes-edge.exe' : 'imcodes-edge';
const realEdgeBin = [
  resolve(testDir, '../../target/debug', binName),
  resolve(testDir, '../../crates/imcodes-edge/target/debug', binName),
].find((p) => existsSync(p)) ?? resolve(testDir, '../../target/debug', binName);

function createFakePtyHostScript(dir: string): string {
  const scriptPath = join(dir, 'fake-pty-host.mjs');
  writeFileSync(
    scriptPath,
    `import * as readline from 'node:readline';
import { writeFileSync } from 'node:fs';

const sessions = new Map();
let pidCounter = 50000;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const cmd = JSON.parse(trimmed);
  if (cmd.type === 'machine.terminal.open') {
    const pid = pidCounter++;
    sessions.set(cmd.terminalId, {
      pid,
      shell: cmd.shell || '/bin/sh',
      args: cmd.args || [],
      cwd: cmd.cwd || null,
      env: cmd.env || {},
      cols: cmd.cols || 80,
      rows: cmd.rows || 24,
    });
    if (process.env.FAKE_PTY_LOG_FILE) {
      writeFileSync(
        process.env.FAKE_PTY_LOG_FILE,
        JSON.stringify({ pid: process.pid, open: cmd }) + '\\n',
        { flag: 'a' },
      );
    }
    emit({
      type: 'machine.terminal.opened',
      terminalId: cmd.terminalId,
      requestId: cmd.requestId,
      pid,
      shell: cmd.shell || 'sh',
      cols: cmd.cols || 80,
      rows: cmd.rows || 24,
    });
    const banner = Buffer.from(\`OPEN:\${cmd.terminalId}:\${cmd.env?.IMCODES_SESSION || ''}\\n\`, 'utf8').toString('base64');
    emit({ type: 'machine.terminal.output', terminalId: cmd.terminalId, data: banner, seq: 1 });
  } else if (cmd.type === 'machine.terminal.input') {
    const s = sessions.get(cmd.terminalId);
    if (!s) {
      emit({ type: 'machine.terminal.error', terminalId: cmd.terminalId, code: 'not_found' });
      return;
    }
    const raw = Buffer.from(cmd.data, 'base64').toString('utf8');
    if (raw.includes('__CRASH_HOST__')) {
      process.exit(42);
    }
    if (raw.includes('__EXIT_SELF__')) {
      sessions.delete(cmd.terminalId);
      emit({ type: 'machine.terminal.exit', terminalId: cmd.terminalId, exitCode: 0 });
      return;
    }
    const echoed = Buffer.from(\`ECHO:\${cmd.terminalId}:\${raw}\`, 'utf8').toString('base64');
    emit({ type: 'machine.terminal.output', terminalId: cmd.terminalId, data: echoed, seq: 2 });
  } else if (cmd.type === 'machine.terminal.resize') {
    const s = sessions.get(cmd.terminalId);
    if (s) {
      s.cols = cmd.cols;
      s.rows = cmd.rows;
      const msg = Buffer.from(\`RESIZE:\${cmd.cols}x\${cmd.rows}\\n\`, 'utf8').toString('base64');
      emit({ type: 'machine.terminal.output', terminalId: cmd.terminalId, data: msg, seq: 3 });
    }
  } else if (cmd.type === 'machine.terminal.close') {
    if (sessions.delete(cmd.terminalId)) {
      emit({ type: 'machine.terminal.exit', terminalId: cmd.terminalId, reason: cmd.reason || 'closed' });
    }
  }
});

rl.on('close', () => {
  for (const [terminalId] of sessions) {
    emit({ type: 'machine.terminal.exit', terminalId, reason: 'pty_host_eof' });
  }
  process.exit(0);
});
`,
    'utf8',
  );
  return scriptPath;
}

describe('BoundedReplayBuffer', () => {
  it('caps retained bytes by dropping oldest chunks and tail-slicing oversized single writes', () => {
    const buf = new BoundedReplayBuffer(1024);
    buf.push(Buffer.alloc(600, 0x41)); // A * 600
    buf.push(Buffer.alloc(600, 0x42)); // B * 600 -> drops A
    expect(buf.byteLength).toBe(600);
    expect(buf.snapshot().equals(Buffer.alloc(600, 0x42))).toBe(true);

    const huge = Buffer.concat([Buffer.alloc(700, 0x43), Buffer.alloc(1024, 0x44)]);
    buf.push(huge);
    expect(buf.byteLength).toBe(1024);
    expect(buf.snapshot().equals(Buffer.alloc(1024, 0x44))).toBe(true);
  });
});

describe('RustPtyHost with --pty-host transport', () => {
  const tempDirs: string[] = [];
  const hosts: RustPtyHost[] = [];
  const prevImcodesHome = process.env.IMCODES_HOME;

  afterEach(async () => {
    await Promise.all(hosts.map((h) => h.shutdownAll()));
    hosts.length = 0;
    if (prevImcodesHome === undefined) delete process.env.IMCODES_HOME;
    else process.env.IMCODES_HOME = prevImcodesHome;
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('multiplexes >8 concurrent shell/script sessions, preserves session env & replay, chunks input, resizes, and auto-restarts on crash', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rust-pty-host-test-'));
    tempDirs.push(dir);
    process.env.IMCODES_HOME = join(dir, 'imcodes-home');
    const fakeBin = createFakePtyHostScript(dir);
    const host = new RustPtyHost({ binaryPath: fakeBin, maxSessions: 64, replayMaxBytes: 16 * 1024 });
    hosts.push(host);

    expect(host.isAvailable()).toBe(true);

    // Launch 12 concurrent sessions (mix of shell and script), exceeding legacy remote cap of 8
    const sessionNames: string[] = [];
    for (let i = 0; i < 12; i++) {
      const agentType = i % 2 === 0 ? 'shell' : 'script';
      const name = i === 0 ? 'deck_proj_w1' : `deck_sub_sh_${i}`;
      sessionNames.push(name);
      const histEnv = shellHistoryEnv(name, agentType, '/bin/sh');
      if (agentType === 'shell') {
        expect(histEnv.HISTFILE).toBeTruthy();
        expect(histEnv.IMCODES_SHELL_HISTFILE).toBeTruthy();
      } else {
        expect(histEnv).toEqual({});
      }
      const meta = await host.openSession(name, {
        agentType,
        shell: '/bin/sh',
        cwd: dir,
        cols: 90,
        rows: 30,
        env: {
          IMCODES_SESSION: name,
          IMCODES_SESSION_LABEL: `${agentType}-${i}`,
          ...histEnv,
        },
      });
      expect(meta.alive).toBe(true);
      expect(meta.sessionName).toBe(name);
    }

    expect(host.listSessions()).toHaveLength(12);

    // Wait briefly for initial OPEN banners to enter replay buffers
    await new Promise((r) => setTimeout(r, 40));

    // Attach replay-enabled subscribers on session 0 (shell) and session 11 (script)
    const chunks0: string[] = [];
    const chunks11: string[] = [];
    const unsub0 = host.subscribe(sessionNames[0]!, (d) => chunks0.push(d.toString('utf8')), { replay: true });
    const unsub11 = host.subscribe(sessionNames[11]!, (d) => chunks11.push(d.toString('utf8')), { replay: true });

    expect(chunks0.join('')).toContain(`OPEN:${sessionNames[0]}:${sessionNames[0]}`);
    expect(chunks11.join('')).toContain(`OPEN:${sessionNames[11]}:${sessionNames[11]}`);

    // Input > 16 KB must be chunked without losing bytes or leaking across sessions
    const bigPayload = 'x'.repeat(20_000) + '\n';
    host.sendInput(sessionNames[0]!, bigPayload);
    host.resizeSession(sessionNames[11]!, 120, 40);

    await vi.waitFor(() => {
      const stripped = chunks0.join('').replaceAll(`ECHO:${sessionNames[0]}:`, '');
      expect(stripped).toContain('x'.repeat(20_000));
      expect(chunks11.join('')).toContain('RESIZE:120x40');
    });
    expect(chunks11.join('')).not.toContain('x'.repeat(100));

    // Simulate unexpected --pty-host crash -> auto-restart + reopen existing sessions cleanly
    host.sendInput(sessionNames[0]!, '__CRASH_HOST__');
    await vi.waitFor(() => {
      expect(chunks0.join('').match(new RegExp(`OPEN:${sessionNames[0]}`, 'g'))?.length ?? 0).toBeGreaterThanOrEqual(2);
    }, { timeout: 5_000 });
    expect(host.isAlive(sessionNames[0]!)).toBe(true);
    expect(host.isAlive(sessionNames[11]!)).toBe(true);

    unsub0();
    unsub11();

    // Closing one session leaves all others alive
    await host.closeSession(sessionNames[0]!, 'test_close');
    expect(host.hasSession(sessionNames[0]!)).toBe(false);
    expect(host.listSessions()).toHaveLength(11);
  });

  it.skipIf(!existsSync(realEdgeBin))(
    'runs real compiled imcodes-edge --pty-host with 10 concurrent shells and real env/resize/replay',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'rust-pty-real-test-'));
      tempDirs.push(dir);
      process.env.IMCODES_HOME = join(dir, 'imcodes-home');

      const host = new RustPtyHost({ binaryPath: realEdgeBin, maxSessions: 64 });
      hosts.push(host);

      const opened = await Promise.all(
        Array.from({ length: 10 }, (_, idx) => {
          const name = `deck_real_sub_${idx}`;
          const agentType = idx % 2 === 0 ? 'shell' : 'script';
          const histEnv = shellHistoryEnv(name, agentType, '/bin/sh');
          return host.openSession(name, {
            agentType,
            shell: '/bin/sh',
            args: ['-i'],
            cwd: dir,
            cols: 96,
            rows: 28,
            env: {
              IMCODES_SESSION: name,
              IMCODES_SESSION_LABEL: `label-${idx}`,
              ...histEnv,
            },
          });
        }),
      );
      expect(opened).toHaveLength(10);
      expect(host.listSessions()).toHaveLength(10);

      // Verify real shell process on session 0 and session 9 sees its exact env & resized tty size
      const outputs0: string[] = [];
      const outputs9: string[] = [];
      const unsub0 = host.subscribe('deck_real_sub_0', (d) => outputs0.push(d.toString('utf8')));
      const unsub9 = host.subscribe('deck_real_sub_9', (d) => outputs9.push(d.toString('utf8')));

      host.resizeSession('deck_real_sub_0', 110, 34);
      host.sendInput(
        'deck_real_sub_0',
        'printf "ENV0=%s:%s:%s SIZE=%s\\n" "$IMCODES_SESSION" "$IMCODES_SESSION_LABEL" "${IMCODES_SHELL_HISTFILE:-none}" "$(stty size)"\n',
      );
      host.sendInput(
        'deck_real_sub_9',
        'printf "ENV9=%s:%s:%s\\n" "$IMCODES_SESSION" "$IMCODES_SESSION_LABEL" "${IMCODES_SHELL_HISTFILE:-none}"\n',
      );

      await vi.waitFor(() => {
        expect(outputs0.join('')).toContain('ENV0=deck_real_sub_0:label-0:');
        expect(outputs0.join('')).toContain('SIZE=34 110');
        expect(outputs9.join('')).toContain('ENV9=deck_real_sub_9:label-9:none');
      }, { timeout: 5_000 });

      unsub0();
      unsub9();

      // Re-attaching a new subscriber with replay=true receives buffered history without re-running commands
      const replayed: string[] = [];
      const unsubReplay = host.subscribe('deck_real_sub_0', (d) => replayed.push(d.toString('utf8')), { replay: true });
      expect(replayed.join('')).toContain('SIZE=34 110');
      unsubReplay();

      await host.closeSession('deck_real_sub_0', 'done');
      expect(host.hasSession('deck_real_sub_0')).toBe(false);
      expect(host.listSessions()).toHaveLength(9);
    },
  );
});
