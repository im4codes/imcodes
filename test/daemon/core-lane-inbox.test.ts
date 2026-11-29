import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoreLaneInboundInbox, replayCoreLaneInbound, scrubCoreLaneInboundPayload } from '../../shared/core-lane-inbox.js';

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
});
