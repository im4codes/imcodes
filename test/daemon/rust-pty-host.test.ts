import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

    expect(await host.isAvailable()).toBe(true);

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

    expect(chunks0.join('')).toContain(`OPEN:${sessionNames[0]}__g`);
    expect(chunks0.join('')).toContain(`:${sessionNames[0]}\n`);
    expect(chunks11.join('')).toContain(`OPEN:${sessionNames[11]}__g`);
    expect(chunks11.join('')).toContain(`:${sessionNames[11]}\n`);
    const firstPtyId = host.getSessionPtyId(sessionNames[0]!);
    expect(firstPtyId).toMatch(new RegExp(`^${sessionNames[0]}__g\\d+$`));

    // Input > 16 KB must be chunked without losing bytes or leaking across sessions
    const bigPayload = 'x'.repeat(20_000) + '\n';
    host.sendInput(sessionNames[0]!, bigPayload);
    host.resizeSession(sessionNames[11]!, 120, 40);

    await vi.waitFor(() => {
      const stripped = chunks0.join('').replace(new RegExp(`ECHO:${sessionNames[0]}__g\\d+:`, 'g'), '');
      expect(stripped).toContain('x'.repeat(20_000));
      expect(chunks11.join('')).toContain('RESIZE:120x40');
    });
    expect(chunks11.join('')).not.toContain('x'.repeat(100));

    // Simulate unexpected --pty-host crash -> auto-restart + reopen with fresh generation ptyId
    host.sendInput(sessionNames[0]!, '__CRASH_HOST__');
    await vi.waitFor(() => {
      expect(chunks0.join('').match(new RegExp(`OPEN:${sessionNames[0]}__g\\d+:`, 'g'))?.length ?? 0).toBeGreaterThanOrEqual(2);
    }, { timeout: 5_000 });
    expect(host.isAlive(sessionNames[0]!)).toBe(true);
    expect(host.isAlive(sessionNames[11]!)).toBe(true);
    expect(host.getSessionPtyId(sessionNames[0]!)).not.toBe(firstPtyId);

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

  it('rejects executables whose --help probe lacks --pty-host (P0 #1 capability probe)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rust-pty-probe-'));
    tempDirs.push(dir);
    const oldBin = join(dir, 'legacy-imcodes-edge');
    writeFileSync(oldBin, '#!/bin/sh\necho "imcodes-edge 0.0.1 legacy help without pty host"\n', 'utf8');
    chmodSync(oldBin, 0o755);

    const legacyHost = new RustPtyHost({ binaryPath: oldBin, disableAutoResolve: true });
    expect(await legacyHost.resolveBinary()).toBeNull();
    expect(await legacyHost.isAvailable()).toBe(false);

    const validBin = join(dir, 'modern-imcodes-edge');
    writeFileSync(validBin, '#!/bin/sh\necho "  imcodes-edge --pty-host [--max-sessions N]"\n', 'utf8');
    chmodSync(validBin, 0o755);

    const modernHost = new RustPtyHost({ binaryPath: validBin, disableAutoResolve: true });
    expect(await modernHost.resolveBinary()).toBe(validBin);
    expect(await modernHost.isAvailable()).toBe(true);
  });

  it('bounds Node stdin backpressure queue and drains queued input without losing control frames (P0 #3)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rust-pty-stdin-bp-'));
    tempDirs.push(dir);
    const fakeBin = createFakePtyHostScript(dir);
    const host = new RustPtyHost({
      binaryPath: fakeBin,
      disableAutoResolve: true,
      maxPendingStdinBytes: 2048,
    });
    hosts.push(host);

    await host.openSession('deck_bp_1', { agentType: 'shell', shell: '/bin/sh', cwd: dir });
    const received: string[] = [];
    const unsub = host.subscribe('deck_bp_1', (d) => received.push(d.toString('utf8')));

    // Force writable backpressure by overriding child.stdin.write temporarily to return false
    const internalChild = (host as unknown as {
      child: { stdin: { write: (chunk: string) => boolean; emit: (ev: string) => boolean } };
    }).child;
    const origWrite = internalChild.stdin.write.bind(internalChild.stdin);
    const heldWrites: string[] = [];
    internalChild.stdin.write = ((chunk: string) => {
      heldWrites.push(chunk);
      return false;
    }) as typeof internalChild.stdin.write;

    host.sendInput('deck_bp_1', 'first-line\n');
    host.sendInput('deck_bp_1', 'second-line\n');
    expect(() => host.sendInput('deck_bp_1', 'x'.repeat(2500))).toThrow(/backpressure queue overflow/);

    // Restore normal write and emit drain -> queued second-line must flush in order
    internalChild.stdin.write = origWrite;
    for (const chunk of heldWrites) origWrite(chunk);
    internalChild.stdin.emit('drain');

    await vi.waitFor(() => {
      const joined = received.join('');
      expect(joined).toContain('first-line');
      expect(joined).toContain('second-line');
      expect(joined.indexOf('first-line')).toBeLessThan(joined.indexOf('second-line'));
    });

    unsub();
    await host.closeSession('deck_bp_1', 'bp_done');
  });

  it('prevents open/close collision on timeout and isolates late stale-generation frames (P0 #4)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rust-pty-lifecycle-'));
    tempDirs.push(dir);
    const trickyBin = join(dir, 'tricky-pty-host.mjs');
    writeFileSync(
      trickyBin,
      `import * as readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let delayedCloseId = null;
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === 'machine.terminal.open') {
    if (cmd.env?.HOLD_OPEN === '1') {
      // Hold opening without sending opened yet; emit exit only after close arrives
      return;
    }
    if (cmd.env?.FAIL_OPEN_ON_CLOSE === '1') {
      // Simulate real open failure (invalid_cwd / spawn_failed) emitting error WITH requestId and NO exit
      setTimeout(() => {
        emit({ type: 'machine.terminal.error', terminalId: cmd.terminalId, requestId: cmd.requestId, code: 'invalid_cwd', message: 'working directory does not exist' });
      }, 40);
      return;
    }
    if (cmd.env?.FAIL_AFTER_TIMEOUT === '1') {
      // Unrelated non-open pty_error must NOT clear closing generation; only the matching requestId open error or exit does
      setTimeout(() => {
        emit({ type: 'machine.terminal.error', terminalId: cmd.terminalId, code: 'pty_error', message: 'unrelated non-open error' });
      }, 180);
      setTimeout(() => {
        emit({ type: 'machine.terminal.error', terminalId: cmd.terminalId, requestId: cmd.requestId, code: 'spawn_failed', message: 'delayed spawn failure' });
      }, 400);
      return;
    }
    emit({ type: 'machine.terminal.opened', terminalId: cmd.terminalId, requestId: cmd.requestId, pid: 7001, shell: 'sh', cols: cmd.cols, rows: cmd.rows });
    emit({ type: 'machine.terminal.output', terminalId: cmd.terminalId, data: Buffer.from('GEN:' + cmd.terminalId + '\\n').toString('base64') });
    return;
  }
  if (cmd.type === 'machine.terminal.input') {
    const raw = Buffer.from(cmd.data, 'base64').toString('utf8');
    if (raw.includes('DELAY_EXIT') && delayedCloseId) {
      const oldId = delayedCloseId;
      delayedCloseId = null;
      // First fire late stale opened/output/exit on oldId before confirming close
      emit({ type: 'machine.terminal.opened', terminalId: oldId, pid: 9999, shell: 'sh', cols: 80, rows: 24 });
      emit({ type: 'machine.terminal.output', terminalId: oldId, data: Buffer.from('STALE_LEAK').toString('base64') });
      emit({ type: 'machine.terminal.exit', terminalId: oldId, reason: 'late_exit' });
    }
    return;
  }
  if (cmd.type === 'machine.terminal.close') {
    if (cmd.reason === 'slow_close_test' || delayedCloseId === cmd.terminalId) {
      if (!delayedCloseId) {
        delayedCloseId = cmd.terminalId;
        setTimeout(() => {
          if (delayedCloseId === cmd.terminalId) {
            delayedCloseId = null;
            emit({ type: 'machine.terminal.opened', terminalId: cmd.terminalId, pid: 7001, shell: 'sh', cols: 80, rows: 24 });
            emit({ type: 'machine.terminal.output', terminalId: cmd.terminalId, data: Buffer.from('STALE_LEAK').toString('base64') });
            emit({ type: 'machine.terminal.exit', terminalId: cmd.terminalId, reason: 'slow_done' });
          }
        }, 500);
      }
      return;
    }
    if (cmd.reason === 'no_slot_after_open_fail' || cmd.reason === 'open_timeout') {
      // Mirror Rust handle_close seeing None after open failed (silently ignored, no exit frame)
      return;
    }
    emit({ type: 'machine.terminal.exit', terminalId: cmd.terminalId, reason: cmd.reason || 'cancelled_during_open' });
  }
});`,
      'utf8',
    );

    const host = new RustPtyHost({ binaryPath: trickyBin, disableAutoResolve: true, closeWaitMs: 300 });
    hosts.push(host);

    // Warm up host process so child spawn latency does not skew the close race window
    await host.openSession('deck_warmup', { shell: '/bin/sh' });
    await host.closeSession('deck_warmup', 'warmup_done');
    const siblingMeta = await host.openSession('deck_other_alive', { shell: '/bin/sh' });
    expect(siblingMeta.alive).toBe(true);

    // 1. Cancel while Opening: waits for cancelled_during_open exit, then reopens cleanly on new ptyId
    const openPending = host.openSession('deck_race', { shell: '/bin/sh', env: { HOLD_OPEN: '1' } });
    const closeRace = host.closeSession('deck_race', 'cancel_open');
    await expect(openPending).rejects.toThrow(/closed before opening completed/);
    await expect(closeRace).resolves.toBeUndefined();
    expect(host.hasSession('deck_race')).toBe(false);

    const meta1 = await host.openSession('deck_race', { shell: '/bin/sh' });
    expect(meta1.alive).toBe(true);
    const gen1Id = host.getSessionPtyId('deck_race')!;
    expect(gen1Id).toMatch(/^deck_race__g\d+$/);

    // 2. Slow close timeout: closeSession rejects, premature openSession refuses,
    // and once late exit arrives the next openSession gets a fresh generation ptyId without leaking stale data.
    await expect(host.closeSession('deck_race', 'slow_close_test')).rejects.toThrow(/close timed out/);
    expect(host.hasSession('deck_race')).toBe(true);
    expect(host.isAlive('deck_race')).toBe(false);
    await expect(host.openSession('deck_race', { shell: '/bin/sh' })).rejects.toThrow(/still closing/);

    // Wait for delayed exit (150ms timer in trickyBin)
    await vi.waitFor(() => {
      expect(host.hasSession('deck_race')).toBe(false);
    }, { timeout: 2_000 });

    const chunks: string[] = [];
    const exits: string[] = [];
    const unsub = host.subscribe('deck_race', (d) => chunks.push(d.toString('utf8')), {
      onExit: (info) => exits.push(info.reason ?? 'exit'),
    });
    const meta2 = await host.openSession('deck_race', { shell: '/bin/sh' });
    expect(meta2.alive).toBe(true);
    const gen2Id = host.getSessionPtyId('deck_race')!;
    expect(gen2Id).not.toBe(gen1Id);

    await vi.waitFor(() => {
      expect(chunks.join('')).toContain(`GEN:${gen2Id}`);
    });
    expect(chunks.join('')).not.toContain('STALE_LEAK');
    expect(exits).toHaveLength(0);
    unsub();

    // 3. P0 #3 Round 2: close while opening + open fails with invalid_cwd/spawn_failed (no exit frame)
    // must settle closing generation cleanly so reopen succeeds while concurrent sibling stays alive!
    const failOpenPending = host.openSession('deck_fail_open', { shell: '/bin/sh', env: { FAIL_OPEN_ON_CLOSE: '1' } });
    const failClose = host.closeSession('deck_fail_open', 'no_slot_after_open_fail');
    await expect(failOpenPending).rejects.toThrow(/closed before opening completed/);
    await expect(failClose).resolves.toBeUndefined();
    expect(host.hasSession('deck_fail_open')).toBe(false);

    const reopenedAfterFail = await host.openSession('deck_fail_open', { shell: '/bin/sh' });
    expect(reopenedAfterFail.alive).toBe(true);
    expect(host.isAlive('deck_other_alive')).toBe(true);

    // 4. Open timeout triggers close -> unrelated non-open error keeps closing armed, then matching open requestId error clears it cleanly
    const timeoutHost = new RustPtyHost({ binaryPath: trickyBin, disableAutoResolve: true, closeWaitMs: 300 });
    hosts.push(timeoutHost);
    // Warm up host using the full default openTimeoutMs so cold child-process spawn latency cannot race warmup on CI
    await timeoutHost.openSession('deck_timeout_warmup', { shell: '/bin/sh' });
    await timeoutHost.closeSession('deck_timeout_warmup', 'warmup');
    (timeoutHost as unknown as { openTimeoutMs: number }).openTimeoutMs = 100;
    await expect(timeoutHost.openSession('deck_timeout_fail', { shell: '/bin/sh', env: { FAIL_AFTER_TIMEOUT: '1' } }))
      .rejects.toThrow(/open timed out/);
    expect(timeoutHost.hasSession('deck_timeout_fail')).toBe(true);
    // At ~180ms unrelated error fires (no requestId) -> still held in closing state
    await new Promise((r) => setTimeout(r, 120));
    expect(timeoutHost.hasSession('deck_timeout_fail')).toBe(true);
    // At ~400ms matching open requestId spawn_failed arrives -> cleared cleanly so reopen succeeds!
    await vi.waitFor(() => {
      expect(timeoutHost.hasSession('deck_timeout_fail')).toBe(false);
    }, { timeout: 1_500 });
    const afterTimeoutReopen = await timeoutHost.openSession('deck_timeout_fail', { shell: '/bin/sh' });
    expect(afterTimeoutReopen.alive).toBe(true);
  });
});
