import { beforeEach, describe, expect, it } from 'vitest';
import { resetDaemonCliControlState, setDaemonCliControlEnabled } from '../../src/daemon/cli-control-state.js';
import { setActiveServerLink } from '../../src/daemon/active-server-link.js';
import { getSession, removeSession, upsertSession } from '../../src/store/session-store.js';
import {
  PROCESS_SHARED_MACHINE_IDLE_GUARD_MS,
  PROCESS_SHARED_MACHINE_WINDOW_QUIET_MS,
  bindProcessSharedMachineActivity,
  bindProcessSharedMachineCommand,
  clearAllDaemonTurnAuthoritiesOnDisconnect,
  clearProcessSharedMachineAuthoritiesForTests,
  markTreeSessionIdle,
  readActiveTreeAuthorityForSession,
  readProcessSharedMachineAuthority,
  refreshOwnerTurnAuthorityForSession,
  releaseProcessSharedMachineAuthority,
  resolveSessionEffectiveSharedMachineAuthority,
  revalidateDeniedOwnerTurnAuthorityForSession,
} from '../../src/daemon/shared-machine-authority-context.js';
import { SHARED_MACHINE_ACTIVITY_KIND, type SharedMachineActivity } from '../../shared/shared-machine-authority.js';

const identity = { sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-1' };
const SESSION = 'deck_a';
const CLOSED = { required: true, authority: null };
const OPEN = { required: false, authority: null };

const owner: SharedMachineActivity = { kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER };
const participant = (actorUserId: string, authority?: string): SharedMachineActivity => (
  { kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT, actorUserId, authority }
);

type Step =
  | {
    act: SharedMachineActivity;
    startsTurn?: boolean;
    /** The session record said 'running' when this input was bound. */
    running?: boolean;
    /** Not written to the terminal yet (recall, delivery lock); `'typed'` writes the oldest such one. */
    undelivered?: boolean;
  }
  | 'idle'
  | 'typed';

/** Replays steps at 10s spacing (past the idle guard) and returns the hook answer at the end. */
function replay(steps: readonly Step[]): { required: boolean; authority: string | null } {
  let now = 1_000_000;
  const waiting: Array<{ typed(at?: number): void }> = [];
  for (const step of steps) {
    now += 10_000;
    if (step === 'idle') releaseProcessSharedMachineAuthority(SESSION, now);
    else if (step === 'typed') waiting.shift()?.typed(now);
    else {
      const binding = bindProcessSharedMachineActivity(SESSION, identity, step.act, {
        now,
        ...(step.startsTurn === undefined ? {} : { startsTurn: step.startsTurn }),
        ...(step.running ? { sessionRunning: true } : {}),
      });
      if (step.undelivered) waiting.push(binding);
      else binding.typed(now);
    }
  }
  return readProcessSharedMachineAuthority(SESSION, identity, now + 1);
}

describe('process shared machine authority context', () => {
  beforeEach(clearProcessSharedMachineAuthoritiesForTests);

  describe('every order of participant send / participant input / owner activity / idle', () => {
    const send = { act: participant('alice', 'tok-send') } as const;
    const input = { act: participant('alice', 'tok-input') } as const;
    const ownerAct = { act: owner } as const;
    const other = { act: participant('bob', 'tok-bob') } as const;
    const typing = { act: participant('alice', 'tok-typing'), startsTurn: false } as const;
    const submit = { act: participant('alice', 'tok-submit'), startsTurn: true } as const;
    const BOUND = { required: true, authority: 'tok-send' };

    const table: Array<[string, readonly Step[], { required: boolean; authority: string | null }]> = [
      ['nothing yet', [], OPEN],
      ['participant send', [send], { required: true, authority: 'tok-send' }],
      ['participant input', [input], { required: true, authority: 'tok-input' }],
      ['input then send (same participant): the latest token', [input, send], { required: true, authority: 'tok-send' }],
      ['send then input (same participant): the latest token', [send, input], { required: true, authority: 'tok-input' }],
      ['owner only', [ownerAct], OPEN],
      ['owner input then owner send', [ownerAct, ownerAct], OPEN],
      ['D2: participant send, then owner send while the turn runs', [send, ownerAct], CLOSED],
      ['D6: owner turn, then participant keystrokes', [ownerAct, input], CLOSED],
      ['owner turn, then participant send', [ownerAct, send], CLOSED],
      ['participant input, then owner input', [input, ownerAct], CLOSED],
      ['participant send, owner, participant again: stays closed', [send, ownerAct, send], CLOSED],
      ['two different participants in one turn', [send, other], CLOSED],
      ['participant, owner, idle: the owner\'s queued turn runs bound to the participant (never owner)', [send, ownerAct, 'idle'], BOUND],
      ['participant, owner, idle, idle: released', [send, ownerAct, 'idle', 'idle'], OPEN],
      ['participant, idle: released', [send, 'idle'], OPEN],
      ['participant, idle, owner: owner runs unrestricted', [send, 'idle', ownerAct], OPEN],
      ['owner, idle, participant: participant bound', [ownerAct, 'idle', send], { required: true, authority: 'tok-send' }],
      ['participant, idle, other participant: only the new one', [send, 'idle', other], { required: true, authority: 'tok-bob' }],
      ['idle with nothing bound', ['idle'], OPEN],
      // Input queued in the TUI during a running turn starts right after the idle edge: one idle ends one turn.
      ['A: participant sends twice (second queued), first idle: the queued turn stays bound', [send, send, 'idle'], BOUND],
      ['A: ... second idle releases', [send, send, 'idle', 'idle'], OPEN],
      ['A: no over-carry, a single participant turn is released by its idle', [send, 'idle'], OPEN],
      ['B: owner turn running, participant queued behind it, first idle: participant turn bound', [ownerAct, send, 'idle'], BOUND],
      ['B: ... second idle releases', [ownerAct, send, 'idle', 'idle'], OPEN],
      ['FIFO: participant turn, owner queued, participant queued; owner\'s turn restricted', [send, ownerAct, send, 'idle'], BOUND],
      ['FIFO: ... the participant\'s queued turn after the owner\'s is still bound', [send, ownerAct, send, 'idle', 'idle'], BOUND],
      ['FIFO: ... and only the third idle releases', [send, ownerAct, send, 'idle', 'idle', 'idle'], OPEN],
      ['two owner turns queued behind a participant turn are each covered, then released', [send, ownerAct, ownerAct, 'idle', 'idle'], BOUND],
      ['two owner turns queued behind a participant turn: third idle releases', [send, ownerAct, ownerAct, 'idle', 'idle', 'idle'], OPEN],
      // An owner-only window carries too (it reads as unrestricted): the count survives so a participant that joins later is placed behind the owner turns still ahead.
      ['owner-only queued turns stay unrestricted while they drain, then release', [ownerAct, ownerAct, ownerAct, 'idle'], OPEN],
      ['P0-b: owner A, owner B (queued), idle, participant C queued behind B, idle: C is still bound', [ownerAct, ownerAct, 'idle', send, 'idle'], BOUND],
      ['P0-b: ... and the next idle releases', [ownerAct, ownerAct, 'idle', send, 'idle', 'idle'], OPEN],
      ['P0-a: participant message while a turn the daemon never saw is running: the first idle ends THAT turn', [{ act: participant('alice', 'tok-send'), running: true }, 'idle'], BOUND],
      ['P0-a: ... the second idle ends the participant turn', [{ act: participant('alice', 'tok-send'), running: true }, 'idle', 'idle'], OPEN],
      ['P0-a regression: the same message on an idle record is released by its idle', [send, 'idle'], OPEN],
      ['P0-a: plain typing while a turn is running still accounts for the in-flight turn', [{ act: participant('alice', 'tok-typing'), startsTurn: false, running: true }, submit, 'idle'], { required: true, authority: 'tok-submit' }],
      // A bound message is typed only after recall and the delivery lock: an idle edge in that gap ended an EARLIER turn.
      ['delivery gap: an idle edge before the message is typed does not release it (turn 0 untracked, record idle)', [{ act: participant('alice', 'tok-send'), undelivered: true }, 'idle'], BOUND],
      ['delivery gap: ... once typed, its own idle ends it', [{ act: participant('alice', 'tok-send'), undelivered: true }, 'idle', 'typed', 'idle'], OPEN],
      ['delivery gap with the in-flight turn counted (record running): the edge ends turn 0, the message stays', [{ act: participant('alice', 'tok-send'), running: true, undelivered: true }, 'idle'], BOUND],
      ['delivery gap with the in-flight turn counted: typed, then its idle releases', [{ act: participant('alice', 'tok-send'), running: true, undelivered: true }, 'idle', 'typed', 'idle'], OPEN],
      ['plain typing never counts as a queued turn', [typing, typing, typing, submit, 'idle'], OPEN],
      ['two submitted lines: the second is a queued turn', [submit, submit, 'idle'], { required: true, authority: 'tok-submit' }],
      ['typing alone then idle: released', [typing, typing, 'idle'], OPEN],
      ['participant without any token fails closed', [{ act: participant('alice') }], CLOSED],
      ['participant without token, then owner', [{ act: participant('alice') }, ownerAct], CLOSED],
      ['tokenless keystroke then the same participant sends with a token', [{ act: participant('alice') }, send], { required: true, authority: 'tok-send' }],
      ['tokenless keystroke then another participant sends', [{ act: participant('alice') }, other], CLOSED],
    ];

    it.each(table)('%s', (_name, steps, expected) => {
      expect(replay(steps)).toEqual(expected);
    });
  });

  it('never returns authority for a required context that cannot be resolved', () => {
    // No token at all.
    bindProcessSharedMachineActivity(SESSION, identity, participant('alice'), { now: 1_000 });
    expect(readProcessSharedMachineAuthority(SESSION, identity, 1_001)).toEqual(CLOSED);
    // A session record without a runtime identity cannot match any caller.
    clearProcessSharedMachineAuthoritiesForTests();
    bindProcessSharedMachineActivity(SESSION, null, participant('alice', 'tok'), { now: 1_000 });
    expect(readProcessSharedMachineAuthority(SESSION, identity, 1_001)).toEqual(CLOSED);
    // A stale hook child of an earlier runtime.
    clearProcessSharedMachineAuthoritiesForTests();
    bindProcessSharedMachineActivity(SESSION, identity, participant('alice', 'tok'), { now: 1_000 });
    expect(readProcessSharedMachineAuthority(SESSION, { ...identity, runtimeEpoch: 'epoch-2' }, 1_001)).toEqual(CLOSED);
    expect(readProcessSharedMachineAuthority(SESSION, { ...identity, sessionInstanceId: 'instance-2' }, 1_001)).toEqual(CLOSED);
  });

  it('a restarted runtime starts a fresh window instead of inheriting the old one', () => {
    bindProcessSharedMachineActivity(SESSION, identity, participant('alice', 'tok'), { now: 1_000 });
    const restarted = { sessionInstanceId: 'instance-2', runtimeEpoch: 'epoch-2' };
    bindProcessSharedMachineActivity(SESSION, restarted, owner, { now: 2_000 });
    expect(readProcessSharedMachineAuthority(SESSION, restarted, 2_001)).toEqual(OPEN);
  });

  it('ignores an idle signal that is only the tail of the previous turn', () => {
    bindProcessSharedMachineActivity(SESSION, identity, participant('alice', 'tok'), { now: 5_000 }).typed(5_000);
    releaseProcessSharedMachineAuthority(SESSION, 5_000 + PROCESS_SHARED_MACHINE_IDLE_GUARD_MS - 1);
    expect(readProcessSharedMachineAuthority(SESSION, identity, 6_000)).toEqual({ required: true, authority: 'tok' });
    releaseProcessSharedMachineAuthority(SESSION, 5_000 + PROCESS_SHARED_MACHINE_IDLE_GUARD_MS);
    expect(readProcessSharedMachineAuthority(SESSION, identity, 6_600)).toEqual(OPEN);
  });

  it('keeps the restriction while the session still reports a running turn, however long it is quiet', () => {
    bindProcessSharedMachineActivity(SESSION, identity, participant('alice', 'tok'), { now: 1_000 });
    const later = 1_000 + PROCESS_SHARED_MACHINE_WINDOW_QUIET_MS * 3;
    expect(readProcessSharedMachineAuthority(SESSION, identity, later, true)).toEqual({ required: true, authority: 'tok' });
    // A running turn is not released by an owner message either.
    bindProcessSharedMachineActivity(SESSION, identity, owner, { now: later, sessionRunning: true });
    expect(readProcessSharedMachineAuthority(SESSION, identity, later + 1, true)).toEqual(CLOSED);
  });

  it('releases a window that has been quiet on a session that is no longer running (no idle edge was seen)', () => {
    bindProcessSharedMachineActivity(SESSION, identity, participant('alice', 'tok'), { now: 1_000 });
    expect(readProcessSharedMachineAuthority(SESSION, identity, 1_000 + PROCESS_SHARED_MACHINE_WINDOW_QUIET_MS - 1, false))
      .toEqual({ required: true, authority: 'tok' });
    expect(readProcessSharedMachineAuthority(SESSION, identity, 1_000 + PROCESS_SHARED_MACHINE_WINDOW_QUIET_MS, false)).toEqual(OPEN);
    // And a bind after that starts fresh rather than mixing with the dead window.
    bindProcessSharedMachineActivity(SESSION, identity, participant('alice', 'tok'), { now: 1_000 });
    bindProcessSharedMachineActivity(SESSION, identity, owner, { now: 1_000 + PROCESS_SHARED_MACHINE_WINDOW_QUIET_MS });
    expect(readProcessSharedMachineAuthority(SESSION, identity, 1_000 + PROCESS_SHARED_MACHINE_WINDOW_QUIET_MS + 1)).toEqual(OPEN);
  });

  describe('settle(): a bound input that never reached the terminal is not a turn', () => {
    it('a rejected or rerouted send leaves no phantom queued turn behind', () => {
      const first = bindProcessSharedMachineActivity(SESSION, identity, participant('alice', 'tok'), { now: 1_000 });
      first.typed(1_000);
      const second = bindProcessSharedMachineActivity(SESSION, identity, participant('alice', 'tok2'), { now: 2_000 });
      second.settle(); // e.g. the send failed after the bind
      second.typed(3_000); // idempotent: no effect after settle
      releaseProcessSharedMachineAuthority(SESSION, 20_000);
      expect(readProcessSharedMachineAuthority(SESSION, identity, 20_001)).toEqual(OPEN);
    });

    it('a settled/typed handle after the window was replaced does not touch the new window', () => {
      const old = bindProcessSharedMachineActivity(SESSION, identity, participant('alice', 'tok'), { now: 1_000 });
      releaseProcessSharedMachineAuthority(SESSION, 1_000 + PROCESS_SHARED_MACHINE_IDLE_GUARD_MS + 10_000); // no-op: undelivered
      clearProcessSharedMachineAuthoritiesForTests();
      bindProcessSharedMachineActivity(SESSION, identity, participant('alice', 'tok'), { now: 50_000 }).typed(50_000);
      old.settle();
      releaseProcessSharedMachineAuthority(SESSION, 80_000);
      expect(readProcessSharedMachineAuthority(SESSION, identity, 80_001)).toEqual(OPEN);
    });
  });

  describe('bindProcessSharedMachineCommand (what the daemon does with a browser command)', () => {
    const record = { ...identity, state: 'idle' };
    const stamped = (role: string) => ({ sharedActor: { actorUserId: 'alice', effectiveActorRole: role } });

    it('treats a server-stamped participant command as participant activity and anything unstamped as owner activity', () => {
      bindProcessSharedMachineCommand(SESSION, record, { ...stamped('participant'), sharedMachineAuthority: ' tok ' }, 1_000);
      expect(readProcessSharedMachineAuthority(SESSION, identity, 1_001)).toEqual({ required: true, authority: 'tok' });
      clearProcessSharedMachineAuthoritiesForTests();
      bindProcessSharedMachineCommand(SESSION, record, { data: 'x' }, 1_000);
      expect(readProcessSharedMachineAuthority(SESSION, identity, 1_001)).toEqual(OPEN);
      clearProcessSharedMachineAuthoritiesForTests();
      bindProcessSharedMachineCommand(SESSION, record, stamped('owner'), 1_000);
      expect(readProcessSharedMachineAuthority(SESSION, identity, 1_001)).toEqual(OPEN);
    });

    it('a participant keystroke without a token binds the participant context with no authority', () => {
      bindProcessSharedMachineCommand(SESSION, record, stamped('participant'), 1_000);
      expect(readProcessSharedMachineAuthority(SESSION, identity, 1_001)).toEqual(CLOSED);
    });

    it('a record without a runtime identity fails closed for a participant command', () => {
      bindProcessSharedMachineCommand(SESSION, undefined, { ...stamped('participant'), sharedMachineAuthority: 'tok' }, 1_000);
      expect(readProcessSharedMachineAuthority(SESSION, identity, 1_001)).toEqual(CLOSED);
    });

    it('an owner command during a participant turn does not unlock it; ESC from either side stays a plain input', () => {
      bindProcessSharedMachineCommand(SESSION, record, { ...stamped('participant'), sharedMachineAuthority: 'tok' }, 1_000);
      bindProcessSharedMachineCommand(SESSION, record, { data: '\u001b' }, 20_000);
      expect(readProcessSharedMachineAuthority(SESSION, identity, 20_001)).toEqual(CLOSED);
    });
  });
});

/**
 * tsk_9a8c291594 — the origin of a turn is the WEAKEST sender among everything that fed it; exec / file / computer-use are execute-class
 * and a participant anywhere in the chain makes them unavailable (the server refuses them again at admission).
 */
describe('process session: origin chain rows', () => {
  beforeEach(() => clearProcessSharedMachineAuthoritiesForTests());

  it('owner then participant in one turn: participant-origin, no authority to borrow', () => {
    bindProcessSharedMachineActivity(SESSION, identity, owner, { now: 1_000, sessionRunning: true });
    bindProcessSharedMachineActivity(SESSION, identity, participant('p-1', 'TOKEN'), { now: 2_000, sessionRunning: true });
    expect(readProcessSharedMachineAuthority(SESSION, identity, 3_000, true)).toEqual(CLOSED);
  });

  it('participant queued while an owner turn is running: the window is participant-origin from that input on, never owner-open', () => {
    bindProcessSharedMachineActivity(SESSION, identity, owner, { now: 1_000, sessionRunning: false });
    expect(readProcessSharedMachineAuthority(SESSION, identity, 1_500, true)).toEqual(OPEN);
    bindProcessSharedMachineActivity(SESSION, identity, participant('p-1', 'TOKEN'), { now: 2_000, sessionRunning: true });
    expect(readProcessSharedMachineAuthority(SESSION, identity, 2_500, true).required).toBe(true);
  });

  it('a participant\'s token alone is borrowed only by that participant\'s turn; a second participant closes it', () => {
    bindProcessSharedMachineActivity(SESSION, identity, participant('p-1', 'TOKEN-1'), { now: 1_000 });
    expect(readProcessSharedMachineAuthority(SESSION, identity, 1_500, true)).toEqual({ required: true, authority: 'TOKEN-1' });
    bindProcessSharedMachineActivity(SESSION, identity, participant('p-2', 'TOKEN-2'), { now: 2_000 });
    expect(readProcessSharedMachineAuthority(SESSION, identity, 2_500, true)).toEqual(CLOSED);
  });

  it('a forged or stale runtime identity never reads an open window', () => {
    bindProcessSharedMachineActivity(SESSION, identity, participant('p-1', 'TOKEN'), { now: 1_000 });
    expect(readProcessSharedMachineAuthority(SESSION, { sessionInstanceId: 'other', runtimeEpoch: 'epoch-1' }, 1_500, true)).toEqual(CLOSED);
  });

  it('binds server-signed ownerMachineAuthority for clean owner turns and clears it when participant or unstamped owner mixes in', () => {
    const record = { ...identity, state: 'idle' };
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run\r', ownerMachineAuthority: ' owner-tok ' }, 1_000);
    expect(readProcessSharedMachineAuthority(SESSION, identity, 1_100, true)).toEqual({
      required: false,
      actorKind: 'owner',
      authority: 'owner-tok',
    });
    expect(readProcessSharedMachineAuthority(SESSION, { sessionInstanceId: 'other', runtimeEpoch: 'epoch-1' }, 1_100, true))
      .toEqual(OPEN);

    // Unstamped local/internal owner activity clears ownerToken (fail closed)
    bindProcessSharedMachineCommand(SESSION, record, { data: 'local\r' }, 1_200);
    expect(readProcessSharedMachineAuthority(SESSION, identity, 1_300, true)).toEqual(OPEN);

    // Re-bind ownerToken, then taint with participant activity -> participant restriction wins and ownerToken is gone
    clearProcessSharedMachineAuthoritiesForTests();
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run\r', ownerMachineAuthority: 'owner-tok-2' }, 2_000);
    bindProcessSharedMachineCommand(SESSION, record, { sharedActor: { actorUserId: 'p-1', effectiveActorRole: 'participant' }, sharedMachineAuthority: 'p-tok' }, 2_100);
    expect(readProcessSharedMachineAuthority(SESSION, identity, 2_200, true)).toEqual(CLOSED);
  });

  it('evicts stale owner trg_, coalesces concurrent WS refreshes, and strictly fails closed for participant turns', async () => {
    const record = { ...identity, state: 'idle' };
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run\r', ownerMachineAuthority: 'trg_stale_owner' }, 1_000);

    let wsCalls = 0;
    let releaseWs!: () => void;
    const requestWsRefresh = async () => {
      wsCalls += 1;
      await new Promise<void>((resolve) => { releaseWs = resolve; });
      return { ok: true, authority: 'trg_fresh_owner' };
    };

    const p1 = refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_stale_owner',
      sessionRunning: true,
      requestWsRefresh,
    });
    const p2 = refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_stale_owner',
      sessionRunning: true,
      requestWsRefresh,
    });

    while (!releaseWs) await new Promise((r) => setTimeout(r, 5));
    releaseWs();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(wsCalls).toBe(1);
    expect(r1).toEqual({ retry: true, authority: 'trg_fresh_owner', source: 'ws_refresh' });
    expect(r2).toEqual({ retry: true, authority: 'trg_fresh_owner', source: 'ws_refresh' });
    expect(readProcessSharedMachineAuthority(SESSION, identity, 1_500, true)).toEqual({
      required: false,
      actorKind: 'owner',
      authority: 'trg_fresh_owner',
    });

    // Delayed replay of evicted trg_stale_owner must never overwrite trg_fresh_owner
    bindProcessSharedMachineCommand(SESSION, record, { data: 'late\r', ownerMachineAuthority: 'trg_stale_owner' }, 1_600);
    expect(readProcessSharedMachineAuthority(SESSION, identity, 1_700, true).authority).toBe('trg_fresh_owner');

    // WS offline WITHOUT verified CLI control or unshared host MUST fail closed (never blind fallback)
    resetDaemonCliControlState();
    const unverifiedOffline = await refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_fresh_owner',
      sessionRunning: true,
      requestWsRefresh: async () => ({ ok: false, reason: 'ws_unavailable' }),
    });
    expect(unverifiedOffline).toEqual({ retry: false, reason: 'ws_unavailable' });

    // WS offline WITH verified CLI control / unshared host -> bounded absent_fallback (`null`)
    setDaemonCliControlEnabled(true, { sharedHost: false });
    const verifiedOfflineFallback = await refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_fresh_owner',
      sessionRunning: true,
      verifyCliControl: async () => ({ enabled: true, sharedHost: false }),
      requestWsRefresh: async () => ({ ok: false, reason: 'ws_unavailable' }),
    });
    expect(verifiedOfflineFallback).toEqual({ retry: true, authority: null, source: 'absent_fallback' });
    resetDaemonCliControlState();

    // Null usedAuthority -> never issues WS refresh
    await expect(refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: null,
      sessionRunning: true,
      requestWsRefresh: async () => ({ ok: true, mode: 'absent_owner' }),
    })).resolves.toEqual({ retry: false, reason: 'no_stale_authority' });

    // WS absent_owner confirmation clears owner trg_ (keeping superseded hash protection) and retries with null
    clearProcessSharedMachineAuthoritiesForTests();
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run\r', ownerMachineAuthority: 'trg_cross_pod_stale' }, 1_800);
    await expect(refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_cross_pod_stale',
      sessionRunning: true,
      requestWsRefresh: async () => ({ ok: true, mode: 'absent_owner' }),
    })).resolves.toEqual({ retry: true, authority: null, source: 'ws_refresh' });
    expect(readProcessSharedMachineAuthority(SESSION, identity, 1_850, true)).toEqual(OPEN);

    // Mid-flight WS disconnect (!fence.isCurrent()) MUST fail closed with ws_disconnected (NEVER absent_fallback)
    clearProcessSharedMachineAuthoritiesForTests();
    setDaemonCliControlEnabled(true, { sharedHost: false });
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run\r', ownerMachineAuthority: 'trg_dc_race' }, 1_900);
    setActiveServerLink({ send: () => {}, isConnected: () => true, getConnectionGeneration: () => 1 });
    let releaseDcWs!: () => void;
    const dcPromise = refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_dc_race',
      sessionRunning: true,
      verifyCliControl: async () => ({ enabled: true, sharedHost: false }),
      requestWsRefresh: async () => {
        await new Promise<void>((resolve) => { releaseDcWs = resolve; });
        return { ok: false, reason: 'ws_unavailable' };
      },
    });
    while (!releaseDcWs) await new Promise((r) => setTimeout(r, 5));
    clearAllDaemonTurnAuthoritiesOnDisconnect();
    setActiveServerLink(null);
    releaseDcWs();
    await expect(dcPromise).resolves.toEqual({ retry: false, reason: 'ws_disconnected' });
    resetDaemonCliControlState();

    // Concurrent coalesced waiters run independent per-waiter verifyRuntimeIdentity checks
    clearProcessSharedMachineAuthoritiesForTests();
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run\r', ownerMachineAuthority: 'trg_coal_race' }, 1_950);
    let releaseCoal!: () => void;
    let waiterBStale = false;
    const wA = refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_coal_race',
      sessionRunning: true,
      verifyRuntimeIdentity: () => ({ ok: true, identity, sessionRunning: true }),
      requestWsRefresh: async () => {
        await new Promise<void>((resolve) => { releaseCoal = resolve; });
        return { ok: true, mode: 'absent_owner' };
      },
    });
    const wB = refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_coal_race',
      sessionRunning: true,
      verifyRuntimeIdentity: () => (waiterBStale ? { ok: false } : { ok: true, identity, sessionRunning: true }),
      requestWsRefresh: async () => ({ ok: true, mode: 'absent_owner' }),
    });
    while (!releaseCoal) await new Promise((r) => setTimeout(r, 5));
    waiterBStale = true;
    releaseCoal();
    await expect(wA).resolves.toEqual({ retry: true, authority: null, source: 'ws_refresh' });
    await expect(wB).resolves.toEqual({ retry: false, reason: 'stale_runtime' });

    // Re-bind owner, then start participant turn -> owner refresh MUST fail closed (never refreshes or falls back)
    clearProcessSharedMachineAuthoritiesForTests();
    bindProcessSharedMachineCommand(SESSION, record, { sharedActor: { actorUserId: 'p-1', effectiveActorRole: 'participant' }, sharedMachineAuthority: 'trg_part_1' }, 2_000);
    const partAttempt = await refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_part_1',
      sessionRunning: true,
      requestWsRefresh: async () => ({ ok: true, authority: 'trg_should_never_mint' }),
    });
    expect(partAttempt).toEqual({ retry: false, reason: 'participant_turn_forbidden' });

    // Mid-flight race: owner WS refresh in flight when participant joins -> discards minted owner token and fails closed
    clearProcessSharedMachineAuthoritiesForTests();
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run\r', ownerMachineAuthority: 'trg_owner_race' }, 3_000);
    let releaseRaceWs!: () => void;
    const racePromise = refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_owner_race',
      sessionRunning: true,
      requestWsRefresh: async () => {
        await new Promise<void>((resolve) => { releaseRaceWs = resolve; });
        return { ok: true, authority: 'trg_late_owner_override' };
      },
    });
    while (!releaseRaceWs) await new Promise((r) => setTimeout(r, 5));
    bindProcessSharedMachineCommand(SESSION, record, { sharedActor: { actorUserId: 'p-1', effectiveActorRole: 'participant' }, sharedMachineAuthority: 'trg_part_race' }, 3_100);
    releaseRaceWs();
    await expect(racePromise).resolves.toEqual({ retry: false, reason: 'participant_turn_forbidden' });
    expect(readProcessSharedMachineAuthority(SESSION, identity, 3_200, true).required).toBe(true);

    // Unknown/forged token NEVER refreshes or borrows a newer cached owner trg_
    clearProcessSharedMachineAuthoritiesForTests();
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run\r', ownerMachineAuthority: 'trg_valid_cached' }, 4_000);
    await expect(refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_forged_unknown',
      sessionRunning: true,
      requestWsRefresh: async () => ({ ok: true, mode: 'absent_owner' }),
    })).resolves.toEqual({ retry: false, reason: 'unverified_owner_origin' });

    // Owner pre-participant token becomes ineligible once participant enters the tree, even after full settlement + new owner turn
    clearProcessSharedMachineAuthoritiesForTests();
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run\r', ownerMachineAuthority: 'trg_pre_participant' }, 4_100);
    bindProcessSharedMachineCommand(SESSION, record, { data: 'part-run\r', sharedActor: { actorUserId: 'p-1', effectiveActorRole: 'participant' }, sharedMachineAuthority: 'trg_part_taint' }, 4_150);
    const settleTs = 4_150 + PROCESS_SHARED_MACHINE_IDLE_GUARD_MS + 10;
    releaseProcessSharedMachineAuthority(SESSION, { now: settleTs, forceSettle: true });
    bindProcessSharedMachineCommand(SESSION, record, { data: 'after-idle\r', ownerMachineAuthority: 'trg_post_participant' }, settleTs + 10);
    await expect(refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_pre_participant',
      sessionRunning: true,
      requestWsRefresh: async () => ({ ok: true, mode: 'absent_owner' }),
    })).resolves.toEqual({ retry: false, reason: 'unverified_owner_origin' });

    // Concurrent newer owner trg_new arriving during WS refresh for trg_old: late absent_owner NEVER clears trg_new
    clearProcessSharedMachineAuthoritiesForTests();
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run-1\r', ownerMachineAuthority: 'trg_old_cas' }, 5_000);
    let releaseCasWs!: () => void;
    const casPromise = refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_old_cas',
      sessionRunning: true,
      requestWsRefresh: async () => {
        await new Promise<void>((resolve) => { releaseCasWs = resolve; });
        return { ok: true, mode: 'absent_owner' };
      },
    });
    while (!releaseCasWs) await new Promise((r) => setTimeout(r, 5));
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run-2\r', ownerMachineAuthority: 'trg_new_cas' }, 5_100);
    releaseCasWs();
    await expect(casPromise).resolves.toEqual({ retry: true, authority: 'trg_new_cas', source: 'cached' });
    expect(readProcessSharedMachineAuthority(SESSION, identity, 5_150, true)).toEqual({
      required: false,
      actorKind: 'owner',
      authority: 'trg_new_cas',
    });

    // WS ws_unavailable offline fallback on sharedHost: requires PG personalSharesPresent === false
    resetDaemonCliControlState();
    clearProcessSharedMachineAuthoritiesForTests();
    setDaemonCliControlEnabled(true, { sharedHost: true });
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run\r', ownerMachineAuthority: 'trg_shared_unknown' }, 6_000);
    await expect(refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_shared_unknown',
      sessionRunning: true,
      verifyCliControl: async () => ({ enabled: true, sharedHost: true }),
      requestWsRefresh: async () => ({ ok: false, reason: 'ws_unavailable' }),
    })).resolves.toEqual({ retry: false, reason: 'ws_unavailable' });

    clearProcessSharedMachineAuthoritiesForTests();
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run\r', ownerMachineAuthority: 'trg_shared_with_personal' }, 6_100);
    await expect(refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_shared_with_personal',
      sessionRunning: true,
      verifyCliControl: async () => ({ enabled: true, sharedHost: true, personalSharesPresent: true }),
      requestWsRefresh: async () => ({ ok: false, reason: 'ws_unavailable' }),
    })).resolves.toEqual({ retry: false, reason: 'ws_unavailable' });

    clearProcessSharedMachineAuthoritiesForTests();
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run\r', ownerMachineAuthority: 'trg_shared_no_personal' }, 6_200);
    await expect(refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_shared_no_personal',
      sessionRunning: true,
      verifyCliControl: async () => ({ enabled: true, sharedHost: true, personalSharesPresent: false }),
      requestWsRefresh: async () => ({ ok: false, reason: 'ws_unavailable' }),
    })).resolves.toEqual({ retry: true, authority: null, source: 'absent_fallback' });
    resetDaemonCliControlState();

    // Pending or rejected refresh MUST remain fail-closed (never open/absent) across ALL canonical loaders
    clearProcessSharedMachineAuthoritiesForTests();
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run\r', ownerMachineAuthority: 'trg_pending_fail_closed' }, 7_000);
    let releasePendingWs!: () => void;
    const pendingRefresh = refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_pending_fail_closed',
      sessionRunning: true,
      requestWsRefresh: async () => {
        await new Promise<void>((resolve) => { releasePendingWs = resolve; });
        return { ok: false, reason: 'shared_tree_turn_unverified' };
      },
    });
    while (!releasePendingWs) await new Promise((r) => setTimeout(r, 5));
    expect(readProcessSharedMachineAuthority(SESSION, identity, 7_010, true)).toEqual(CLOSED);
    expect(resolveSessionEffectiveSharedMachineAuthority({
      sessionName: SESSION,
      identity,
      sessionRunning: true,
      now: 7_010,
    })).toMatchObject({ required: true, isParticipantScoped: false, actorKind: 'owner', authority: null });
    releasePendingWs();
    await expect(pendingRefresh).resolves.toEqual({ retry: false, reason: 'shared_tree_turn_unverified' });
    // After denial, subsequent canonical reads MUST stay fail-closed (NOT open absent)
    expect(readProcessSharedMachineAuthority(SESSION, identity, 7_020, true)).toEqual(CLOSED);
    expect(resolveSessionEffectiveSharedMachineAuthority({
      sessionName: SESSION,
      identity,
      sessionRunning: true,
      now: 7_020,
    })).toMatchObject({ required: true, isParticipantScoped: false, actorKind: 'owner', authority: null });

    // Transport adapter holding stale trg_ while denied MUST also stay fail-closed (never resurrects trg_old or open absent)
    expect(resolveSessionEffectiveSharedMachineAuthority({
      sessionName: SESSION,
      identity,
      sessionRunning: true,
      now: 7_025,
      runtime: {
        sending: true,
        getTurnOriginSummary: () => ({
          state: 'owner',
          actorUserId: null,
          authority: 'trg_pending_fail_closed',
          authorityIssueSeq: 1,
          revokeTokenHashes: [],
        }),
      },
    })).toMatchObject({ required: true, isParticipantScoped: false, actorKind: 'owner', authority: null });

    // Only explicit Option 1 confirmation transitions denied -> confirmed absent
    await expect(refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_pending_fail_closed',
      sessionRunning: true,
      requestWsRefresh: async () => ({ ok: true, mode: 'absent_owner' }),
    })).resolves.toEqual({ retry: true, authority: null, source: 'ws_refresh' });
    expect(readProcessSharedMachineAuthority(SESSION, identity, 7_030, true)).toEqual(OPEN);
    expect(resolveSessionEffectiveSharedMachineAuthority({
      sessionName: SESSION,
      identity,
      sessionRunning: true,
      now: 7_030,
    })).toMatchObject({ required: false, isParticipantScoped: false, authority: null });

    // Denied offline PG fallback also keeps fail-closed across subsequent canonical reads
    resetDaemonCliControlState();
    clearProcessSharedMachineAuthoritiesForTests();
    setDaemonCliControlEnabled(true, { sharedHost: true });
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run\r', ownerMachineAuthority: 'trg_offline_denied' }, 7_100);
    await expect(refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_offline_denied',
      sessionRunning: true,
      verifyCliControl: async () => ({ enabled: true, sharedHost: true, personalSharesPresent: true }),
      requestWsRefresh: async () => ({ ok: false, reason: 'ws_unavailable' }),
    })).resolves.toEqual({ retry: false, reason: 'ws_unavailable' });
    expect(readProcessSharedMachineAuthority(SESSION, identity, 7_110, true)).toEqual(CLOSED);
    expect(resolveSessionEffectiveSharedMachineAuthority({
      sessionName: SESSION,
      identity,
      sessionRunning: true,
      now: 7_110,
    })).toMatchObject({ required: true, isParticipantScoped: false, actorKind: 'owner', authority: null });

    // Fresh owner trg_new clears denied state immediately and rejects late denial
    clearProcessSharedMachineAuthoritiesForTests();
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run-1\r', ownerMachineAuthority: 'trg_old_denial_race' }, 7_200);
    let releaseDeniedRace!: () => void;
    const deniedRacePromise = refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_old_denial_race',
      sessionRunning: true,
      requestWsRefresh: async () => {
        await new Promise<void>((resolve) => { releaseDeniedRace = resolve; });
        return { ok: false, reason: 'shared_tree_turn_unverified' };
      },
    });
    while (!releaseDeniedRace) await new Promise((r) => setTimeout(r, 5));
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run-2\r', ownerMachineAuthority: 'trg_new_denial_race' }, 7_210);
    releaseDeniedRace();
    await expect(deniedRacePromise).resolves.toEqual({ retry: true, authority: 'trg_new_denial_race', source: 'cached' });
    expect(readProcessSharedMachineAuthority(SESSION, identity, 7_220, true)).toEqual({
      required: false,
      actorKind: 'owner',
      authority: 'trg_new_denial_race',
    });

    // Pending/denied state survives real clearAllDaemonTurnAuthoritiesOnDisconnect (zero raw trg_ in RAM)
    // and bounded revalidation only unblocks transient outages when Option 1 confirms, keeping explicit refusal locked.
    clearProcessSharedMachineAuthoritiesForTests();
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run\r', ownerMachineAuthority: 'trg_dc_lifecycle' }, 8_000);
    await expect(refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_dc_lifecycle',
      sessionRunning: true,
      requestWsRefresh: async () => ({ ok: false, reason: 'ws_unavailable' }),
    })).resolves.toEqual({ retry: false, reason: 'ws_unavailable' });
    clearAllDaemonTurnAuthoritiesOnDisconnect();
    const afterDcTree = readActiveTreeAuthorityForSession(SESSION);
    expect(afterDcTree).toMatchObject({ kind: 'owner', ownerRefreshState: 'denied', ownerRefreshReason: 'ws_unavailable' });
    expect(JSON.stringify(afterDcTree)).not.toContain('trg_');
    expect(readProcessSharedMachineAuthority(SESSION, identity, 8_010, true)).toEqual(CLOSED);

    // Bounded revalidation recovers cleanly across disconnect once control plane confirms absent_owner
    await expect(revalidateDeniedOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      sessionRunning: true,
      requestWsRefresh: async () => ({ ok: true, mode: 'absent_owner' }),
    })).resolves.toEqual({ retry: true, authority: null, source: 'ws_refresh' });
    expect(readProcessSharedMachineAuthority(SESSION, identity, 8_020, true)).toEqual(OPEN);

    // Explicit refusal across disconnect remains locked and never auto-unblocks via revalidateDeniedOwnerTurnAuthorityForSession
    clearProcessSharedMachineAuthoritiesForTests();
    bindProcessSharedMachineCommand(SESSION, record, { data: 'run\r', ownerMachineAuthority: 'trg_dc_explicit_refusal' }, 8_100);
    await expect(refreshOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      usedAuthority: 'trg_dc_explicit_refusal',
      sessionRunning: true,
      requestWsRefresh: async () => ({ ok: false, reason: 'shared_tree_turn_unverified' }),
    })).resolves.toEqual({ retry: false, reason: 'shared_tree_turn_unverified' });
    clearAllDaemonTurnAuthoritiesOnDisconnect();
    expect(readProcessSharedMachineAuthority(SESSION, identity, 8_110, true)).toEqual(CLOSED);
    await expect(revalidateDeniedOwnerTurnAuthorityForSession({
      sessionName: SESSION,
      identity,
      sessionRunning: true,
      requestWsRefresh: async () => ({ ok: true, mode: 'absent_owner' }),
    })).resolves.toEqual({ retry: false, reason: 'shared_tree_turn_unverified' });
    expect(readProcessSharedMachineAuthority(SESSION, identity, 8_120, true)).toEqual(CLOSED);

    // Same surviving session marked idle (`state: 'idle'` + markTreeSessionIdle) preserves pending/denied lock
    // across disconnect & reconnect until the next scheduled/normal wakeup revalidates or explicit removal clears it.
    clearProcessSharedMachineAuthoritiesForTests();
    const idleLifecycleBase = {
      name: SESSION,
      projectName: 'idle-lifecycle',
      projectDir: '/tmp/idle-lifecycle',
      agentType: 'claude-code' as const,
      role: 'brain' as const,
      state: 'running' as const,
      createdAt: 9_000,
      updatedAt: 9_000,
      ...identity,
    };
    try {
      upsertSession(idleLifecycleBase);
      const liveSession = getSession(SESSION)!;
      const liveIdentity = {
        sessionInstanceId: liveSession.sessionInstanceId!,
        runtimeEpoch: liveSession.runtimeEpoch!,
      };
      bindProcessSharedMachineCommand(SESSION, liveSession, { data: 'run\r', ownerMachineAuthority: 'trg_idle_transient' }, 9_000);
      await expect(refreshOwnerTurnAuthorityForSession({
        sessionName: SESSION,
        identity: liveIdentity,
        usedAuthority: 'trg_idle_transient',
        sessionRunning: true,
        requestWsRefresh: async () => ({ ok: false, reason: 'ws_unavailable' }),
      })).resolves.toEqual({ retry: false, reason: 'ws_unavailable' });
      // Transition same session cleanly to idle (`activeSessions.size === 0`) before disconnect
      upsertSession({ ...liveSession, state: 'idle' });
      markTreeSessionIdle(SESSION, 9_010);
      expect(readActiveTreeAuthorityForSession(SESSION)?.activeSessionCount).toBe(0);
      clearAllDaemonTurnAuthoritiesOnDisconnect();
      expect(readActiveTreeAuthorityForSession(SESSION)).toMatchObject({
        kind: 'owner',
        ownerRefreshState: 'denied',
        ownerRefreshReason: 'ws_unavailable',
      });
      // Next scheduled/idle wakeup (`sessionRunning: false`) sees fail-closed until Option 1 confirms recovery
      expect(readProcessSharedMachineAuthority(SESSION, liveIdentity, 9_020, false)).toEqual(CLOSED);
      await expect(revalidateDeniedOwnerTurnAuthorityForSession({
        sessionName: SESSION,
        identity: liveIdentity,
        sessionRunning: false,
        requestWsRefresh: async () => ({ ok: true, mode: 'absent_owner' }),
      })).resolves.toEqual({ retry: true, authority: null, source: 'ws_refresh' });
      expect(readProcessSharedMachineAuthority(SESSION, liveIdentity, 9_030, false)).toEqual(OPEN);

      // Explicit refusal on an idle surviving tree stays fail-closed across disconnect until real removal/replacement
      clearProcessSharedMachineAuthoritiesForTests();
      upsertSession({ ...liveSession, state: 'running' });
      bindProcessSharedMachineCommand(SESSION, getSession(SESSION)!, { data: 'run\r', ownerMachineAuthority: 'trg_idle_refused' }, 9_100);
      await expect(refreshOwnerTurnAuthorityForSession({
        sessionName: SESSION,
        identity: liveIdentity,
        usedAuthority: 'trg_idle_refused',
        sessionRunning: true,
        requestWsRefresh: async () => ({ ok: false, reason: 'shared_tree_turn_unverified' }),
      })).resolves.toEqual({ retry: false, reason: 'shared_tree_turn_unverified' });
      upsertSession({ ...getSession(SESSION)!, state: 'idle' });
      markTreeSessionIdle(SESSION, 9_110);
      clearAllDaemonTurnAuthoritiesOnDisconnect();
      expect(readProcessSharedMachineAuthority(SESSION, liveIdentity, 9_120, false)).toEqual(CLOSED);
      await expect(revalidateDeniedOwnerTurnAuthorityForSession({
        sessionName: SESSION,
        identity: liveIdentity,
        sessionRunning: false,
        requestWsRefresh: async () => ({ ok: true, mode: 'absent_owner' }),
      })).resolves.toEqual({ retry: false, reason: 'shared_tree_turn_unverified' });
      expect(readProcessSharedMachineAuthority(SESSION, liveIdentity, 9_130, false)).toEqual(CLOSED);

      // Replaced / stopped session identity does not inherit old instance lock; disconnect clears stopped lock
      const replacedIdentity = { sessionInstanceId: 'replaced-inst', runtimeEpoch: 'replaced-epoch' };
      expect(readProcessSharedMachineAuthority(SESSION, replacedIdentity, 9_140, false)).toEqual(OPEN);
      upsertSession({ ...getSession(SESSION)!, state: 'stopped' });
      clearAllDaemonTurnAuthoritiesOnDisconnect();
      expect(readActiveTreeAuthorityForSession(SESSION)).toBeNull();

      // Explicit removal cleans up any remaining lock
      const removedRec = getSession(SESSION)!;
      const removedIdentity = { sessionInstanceId: removedRec.sessionInstanceId!, runtimeEpoch: removedRec.runtimeEpoch! };
      bindProcessSharedMachineCommand(SESSION, removedRec, { data: 'run\r', ownerMachineAuthority: 'trg_remove_cleanup' }, 9_200);
      await expect(refreshOwnerTurnAuthorityForSession({
        sessionName: SESSION,
        identity: removedIdentity,
        usedAuthority: 'trg_remove_cleanup',
        sessionRunning: true,
        requestWsRefresh: async () => ({ ok: false, reason: 'shared_tree_turn_unverified' }),
      })).resolves.toEqual({ retry: false, reason: 'shared_tree_turn_unverified' });
      removeSession(SESSION);
      expect(readActiveTreeAuthorityForSession(SESSION)).toBeNull();
    } finally {
      removeSession(SESSION);
      resetDaemonCliControlState();
    }
  });
});
