import { describe, expect, it } from 'vitest';
import { WatchProjectionStore } from '../src/watch-projection.js';

describe('WatchProjectionStore.updateSubSessionLabel', () => {
  it('updates only title on an existing sub-session while preserving type, state, parent, and model', () => {
    const store = new WatchProjectionStore({ serverId: 'srv-1' });
    store.addSubSession({
      sessionName: 'deck_sub_w1',
      sessionType: 'codex-sdk',
      state: 'working',
      label: 'Old Label',
      parentSession: 'deck_proj_brain',
      activeModel: 'gpt-5',
      requestedModel: 'gpt-5',
    }, 'srv-1');

    expect(store.updateSubSessionLabel('deck_sub_w1', 'New Label')).toBe(true);
    const snap1 = store.getSnapshot();
    const row1 = snap1.sessions.find((s) => s.sessionName === 'deck_sub_w1');
    expect(row1).toMatchObject({
      serverId: 'srv-1',
      sessionName: 'deck_sub_w1',
      title: 'New Label',
      state: 'working',
      isSubSession: true,
      activeModel: 'gpt-5',
      requestedModel: 'gpt-5',
    });
    expect(row1?.agentBadge).toBeTruthy();

    // Clearing label resets title without changing state/type/model or removing row
    expect(store.updateSubSessionLabel('deck_sub_w1', null)).toBe(true);
    const row2 = store.getSnapshot().sessions.find((s) => s.sessionName === 'deck_sub_w1');
    expect(row2?.title).toBe('w1');
    expect(row2?.state).toBe('working');
    expect(row2?.activeModel).toBe('gpt-5');
    expect(row2?.agentBadge).toBe(row1?.agentBadge);
  });

  it('does NOT synthesize a default shell/idle/null-parent row for an unloaded sub-session', () => {
    const store = new WatchProjectionStore({ serverId: 'srv-1' });
    expect(store.updateSubSessionLabel('deck_sub_missing', 'Ghost')).toBe(false);
    expect(store.getSnapshot().sessions).toHaveLength(0);
  });
});
