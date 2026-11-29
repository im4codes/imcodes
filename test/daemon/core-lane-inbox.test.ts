import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CoreLaneInboundInbox,
  CoreLaneInboundScrubError,
  replayCoreLaneInbound,
  scrubCoreLaneInboundPayload,
  tryScrubCoreLaneInboundPayload,
} from '../../shared/core-lane-inbox.js';

function makeDeepPayload(depth: number, authorityToken: string): string {
  let obj: Record<string, unknown> = { sharedMachineAuthority: authorityToken };
  for (let i = 0; i < depth; i += 1) {
    obj = { nested: obj };
  }
  return JSON.stringify({
    type: 'session.send',
    commandId: 'c-deep',
    sessionName: 'deck-a',
    text: 'hello',
    extra: obj,
  });
}

describe('core-lane durable inbound inbox', () => {
  it('replays pending entries without recursion after a worker restart', () => {
    const seen: string[] = [];
    replayCoreLaneInbound([{ id: 'i1', commandId: 'c1', session: 'deck-a', payload: 'x', ts: 1 }], (entry) => seen.push(entry.id));
    expect(seen).toEqual(['i1']);
  });

  it('replays an fsynced handoff after a worker restart and removes it only on commit', () => {
    const dir = mkdtempSync(join(tmpdir(), 'core-lane-inbox-'));
    try {
      const file = join(dir, 'inbound.jsonl');
      const entry = { id: 'i1', commandId: 'c1', session: 'deck-a', payload: JSON.stringify({ type: 'session.send', commandId: 'c1', sessionName: 'deck-a', text: 'x' }), ts: Date.now() };
      const first = new CoreLaneInboundInbox(file);
      first.append(entry);
      expect(new CoreLaneInboundInbox(file).pending()).toEqual([entry]);
      expect(readFileSync(file, 'utf8')).toContain('"kind":"entry"');
      const restarted = new CoreLaneInboundInbox(file);
      restarted.acknowledge('i1');
      expect(new CoreLaneInboundInbox(file).pending()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('acks an old replay without dropping a newer handoff', () => {
    const dir = mkdtempSync(join(tmpdir(), 'core-lane-inbox-mixed-'));
    try {
      const file = join(dir, 'inbound.jsonl');
      const first = new CoreLaneInboundInbox(file);
      const oldEntry = { id: 'old', commandId: 'old-command', session: 'deck-a', payload: 'old', ts: 1 };
      const newEntry = { id: 'new', commandId: 'new-command', session: 'deck-a', payload: 'new', ts: 2 };
      first.append(oldEntry);
      first.append(newEntry);

      // A concurrent recovery may finish the old command first.  Its durable
      // ack must leave the newer command available for the replacement worker.
      first.acknowledge(oldEntry.id);
      const replayed: string[] = [];
      replayCoreLaneInbound(new CoreLaneInboundInbox(file).pending(), (entry) => replayed.push(entry.id));
      expect(replayed).toEqual(['new']);
      expect(new CoreLaneInboundInbox(file).pending()).toEqual([newEntry]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('strips sharedMachineAuthority and ownerMachineAuthority before disk write and scrubs legacy persisted files on load/replay', () => {
    const dir = mkdtempSync(join(tmpdir(), 'core-lane-inbox-scrub-'));
    try {
      const file = join(dir, 'inbound.jsonl');
      const legacyPayload = JSON.stringify({
        type: 'session.send',
        commandId: 'c-legacy',
        sessionName: 'deck-a',
        text: 'hello trg_user_prompt_text',
        sharedMachineAuthority: 'trg_legacy_shared',
        ownerMachineAuthority: 'trg_legacy_owner',
        authorityIssueSeq: 9,
        nested: { sharedMachineAuthority: 'trg_legacy_nested' },
      });
      writeFileSync(file, `${JSON.stringify({ kind: 'entry', entry: { id: 'legacy-1', commandId: 'c-legacy', session: 'deck-a', payload: legacyPayload, ts: 1 } })}\n`, 'utf8');

      const inbox = new CoreLaneInboundInbox(file);
      const pending = inbox.pending();
      expect(pending).toHaveLength(1);
      const parsedPending = JSON.parse(pending[0]!.payload) as Record<string, unknown>;
      expect(parsedPending.text).toBe('hello trg_user_prompt_text');
      expect(parsedPending.sharedMachineAuthority).toBeUndefined();
      expect(parsedPending.ownerMachineAuthority).toBeUndefined();
      expect(parsedPending.authorityIssueSeq).toBeUndefined();
      expect((parsedPending.nested as Record<string, unknown>).sharedMachineAuthority).toBeUndefined();

      const diskAfterLoad = readFileSync(file, 'utf8');
      expect(diskAfterLoad).not.toContain('trg_legacy_shared');
      expect(diskAfterLoad).not.toContain('trg_legacy_owner');
      expect(diskAfterLoad).not.toContain('trg_legacy_nested');
      expect(diskAfterLoad).not.toContain('sharedMachineAuthority');
      expect(diskAfterLoad).not.toContain('ownerMachineAuthority');
      expect(diskAfterLoad).not.toContain('authorityIssueSeq');

      const directReplayed: string[] = [];
      replayCoreLaneInbound([{ id: 'raw-1', commandId: 'c-raw', session: 'deck-a', payload: legacyPayload, ts: 2 }], (entry) => {
        directReplayed.push(entry.payload);
      });
      expect(directReplayed[0]).toBe(scrubCoreLaneInboundPayload(legacyPayload));
      expect(directReplayed[0]).not.toContain('trg_legacy_shared');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed on excessive nesting without falling back to raw authority tokens and preserves other safe records', () => {
    const dir = mkdtempSync(join(tmpdir(), 'core-lane-inbox-depth-'));
    try {
      const deep = makeDeepPayload(140, 'trg_deep_secret_leak');
      const scrubResult = tryScrubCoreLaneInboundPayload(deep);
      expect(scrubResult).toEqual({ ok: false, reason: 'depth_exceeded' });
      expect(() => scrubCoreLaneInboundPayload(deep)).toThrow(CoreLaneInboundScrubError);

      const file = join(dir, 'inbound.jsonl');
      const inbox = new CoreLaneInboundInbox(file);
      expect(() => inbox.append({ id: 'bad-1', commandId: 'c-bad', session: 'deck-a', payload: deep, ts: 1 })).toThrow(CoreLaneInboundScrubError);
      expect(inbox.pending()).toEqual([]);

      // Legacy file containing both an unscrubbable record and a recoverable safe record:
      // load() must drop the blocked record while preserving the safe record.
      const safePayload = JSON.stringify({ type: 'session.send', commandId: 'c-safe', sessionName: 'deck-a', text: 'safe', sharedMachineAuthority: 'trg_legacy' });
      writeFileSync(
        file,
        [
          JSON.stringify({ kind: 'entry', entry: { id: 'bad-legacy', commandId: 'c-bad', session: 'deck-a', payload: deep, ts: 1 } }),
          JSON.stringify({ kind: 'entry', entry: { id: 'safe-legacy', commandId: 'c-safe', session: 'deck-a', payload: safePayload, ts: 2 } }),
        ].join('\n') + '\n',
        'utf8',
      );
      const loaded = new CoreLaneInboundInbox(file);
      expect(loaded.pending().map((e) => e.id)).toEqual(['safe-legacy']);
      const disk = readFileSync(file, 'utf8');
      expect(disk).not.toContain('trg_deep_secret_leak');
      expect(disk).not.toContain('trg_legacy');

      const replayedIds: string[] = [];
      replayCoreLaneInbound(
        [
          { id: 'bad-replay', commandId: 'c-bad', session: 'deck-a', payload: deep, ts: 1 },
          { id: 'safe-replay', commandId: 'c-safe', session: 'deck-a', payload: safePayload, ts: 2 },
        ],
        (entry) => replayedIds.push(entry.id),
      );
      expect(replayedIds).toEqual(['safe-replay']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps in-memory index consistent across EISDIR failures on append, acknowledge, and compact', () => {
    const dir = mkdtempSync(join(tmpdir(), 'core-lane-inbox-eisdir-'));
    const file = join(dir, 'inbound.jsonl');
    const tmpBlock = `${file}.tmp-${process.pid}`;
    try {
      const inbox = new CoreLaneInboundInbox(file);
      const entry = {
        id: 'eisdir-1',
        commandId: 'c-eisdir',
        session: 'deck-a',
        payload: JSON.stringify({ type: 'session.send', commandId: 'c-eisdir', sessionName: 'deck-a', text: 'ok' }),
        ts: 1,
      };

      // 1. append EISDIR must NOT leave entry in memory index
      mkdirSync(file);
      expect(() => inbox.append(entry)).toThrow();
      expect(inbox.pending()).toEqual([]);

      // Restore path and retry append -> succeeds cleanly
      rmSync(file, { recursive: true, force: true });
      inbox.append(entry);
      expect(inbox.pending()).toEqual([entry]);

      // 2. acknowledge EISDIR must keep entry in memory index for retry
      const persisted = readFileSync(file, 'utf8');
      rmSync(file, { force: true });
      mkdirSync(file);
      expect(() => inbox.acknowledge(entry.id)).toThrow();
      expect(inbox.pending()).toEqual([entry]);

      // Restore file and retry acknowledge -> succeeds and drains to empty
      rmSync(file, { recursive: true, force: true });
      writeFileSync(file, persisted, 'utf8');
      inbox.acknowledge(entry.id);
      expect(inbox.pending()).toEqual([]);
      expect(new CoreLaneInboundInbox(file).pending()).toEqual([]);

      // 3. compact EISDIR after durable ACK must still remove in-memory entry and survive restart
      const entry2 = { ...entry, id: 'eisdir-2', commandId: 'c-eisdir-2', ts: 2 };
      inbox.append(entry2);
      mkdirSync(tmpBlock);
      expect(() => inbox.acknowledge(entry2.id)).not.toThrow();
      expect(inbox.pending()).toEqual([]);
      expect(inbox.hasPendingRewrite()).toBe(true);
      expect(new CoreLaneInboundInbox(file).pending()).toEqual([]);
      rmSync(tmpBlock, { recursive: true, force: true });
      expect(inbox.flushRewrite()).toBe(true);
      expect(inbox.hasPendingRewrite()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tracks pending rewrite for already-ACKed legacy secrets when startup compact fails and cleans disk on recovery with zero new messages', () => {
    const dir = mkdtempSync(join(tmpdir(), 'core-lane-inbox-legacy-retry-'));
    const file = join(dir, 'inbound.jsonl');
    const tmpBlock = `${file}.tmp-${process.pid}`;
    try {
      const legacyPayload = JSON.stringify({
        type: 'session.send',
        commandId: 'c-acked',
        sessionName: 'deck-a',
        text: 'hello',
        sharedMachineAuthority: 'trg_acked_plaintext_secret',
      });
      writeFileSync(
        file,
        [
          JSON.stringify({ kind: 'entry', entry: { id: 'old-acked', commandId: 'c-acked', session: 'deck-a', payload: legacyPayload, ts: 1 } }),
          JSON.stringify({ kind: 'ack', id: 'old-acked' }),
        ].join('\n') + '\n',
        'utf8',
      );
      mkdirSync(tmpBlock);

      const inbox = new CoreLaneInboundInbox(file);
      expect(inbox.pending()).toEqual([]);
      expect(inbox.hasPendingRewrite()).toBe(true);
      expect(readFileSync(file, 'utf8')).toContain('trg_acked_plaintext_secret');

      // Disk recovers without any new inbound message: flushRewrite() wipes legacy plaintext.
      rmSync(tmpBlock, { recursive: true, force: true });
      expect(inbox.flushRewrite()).toBe(true);
      expect(inbox.hasPendingRewrite()).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('repairs torn trailing fragments lacking newline before the next append so second entry survives restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'core-lane-inbox-tail-'));
    const file = join(dir, 'inbound.jsonl');
    try {
      const first = {
        id: 'tail-1',
        commandId: 'c-tail-1',
        session: 'deck-a',
        payload: JSON.stringify({ type: 'session.send', commandId: 'c-tail-1', sessionName: 'deck-a', text: 'first' }),
        ts: 1,
      };
      const second = {
        id: 'tail-2',
        commandId: 'c-tail-2',
        session: 'deck-a',
        payload: JSON.stringify({ type: 'session.send', commandId: 'c-tail-2', sessionName: 'deck-a', text: 'second' }),
        ts: 2,
      };
      // Write first valid record plus a truncated second line missing trailing newline.
      writeFileSync(
        file,
        `${JSON.stringify({ kind: 'entry', entry: first })}\n{"kind":"entry","entry":{"id":"broken"`,
        'utf8',
      );

      const inbox = new CoreLaneInboundInbox(file);
      expect(inbox.pending()).toEqual([first]);
      inbox.append(second);
      expect(inbox.pending()).toEqual([first, second]);

      // Restarting must reload BOTH first and second cleanly (second was not glued to torn fragment).
      const reloaded = new CoreLaneInboundInbox(file);
      expect(reloaded.pending()).toEqual([first, second]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
