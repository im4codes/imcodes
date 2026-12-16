import { describe, expect, it } from 'vitest';
import { taskPairDisplaySessionLabel, taskPairDisplayTitle, taskPairSessionLabel, taskPairResolveDisplaySessionLabel } from '../../shared/task-pair-display.js';

import { scanTaskPairMarkers } from '../../shared/task-pair.js';

const auto = 'deck_sub_pair_auto_0123456789abcdef';
describe('task-pair display identity', () => {
  it.each(['tsk_service_preexecution_fee_20261010', 'a'.repeat(180), 'task-1', '7c52-450a'])('never uses an identifier as its title: %s', (id) => {
    expect(taskPairDisplayTitle(` ${id} `, id)).toBeUndefined();
    expect(taskPairDisplayTitle(undefined, id)).toBeUndefined();
    expect(taskPairDisplayTitle(' ', id)).toBeUndefined();
    expect(taskPairDisplayTitle('修复排序任务', id)).toBe('修复排序任务');
  });
  it('falls back to brief description when title is absent or generic placeholder', () => {
    expect(taskPairDisplayTitle('未命名任务', 'task-1', '## 目标\n修复登录页面跳转异常')).toBe('修复登录页面跳转异常');
    expect(taskPairDisplayTitle('Untitled task', 'task-1', 'contractRef: std/v1\n\n## Goal\nImplement dark mode toggle')).toBe('Implement dark mode toggle');
    expect(taskPairDisplayTitle(undefined, 'task-1', 'Add export to CSV button')).toBe('Add export to CSV button');
    expect(taskPairDisplayTitle('我的自定义任务', 'task-1', '## Goal\nOther text')).toBe('我的自定义任务');
    expect(taskPairDisplayTitle(undefined, 'tsk_9999999999', 'Continue tsk_1234567890')).toBe('Continue [task]');
    expect(taskPairDisplayTitle('Fix Pair tsk_1234567890 crash', 'tsk_9999999999')).toBe('Fix Pair crash');
  });
  it.each(['executor', 'auditor'] as const)('projects the complete old %s label, including truncated CJK and absent title', (role) => {
    for (const taskId of ['tsk_service_preexecution_fee_20261010', 'task-1', '7c52-450a']) {
      for (const ending of ['', ': 中文任务', `: ${'中'.repeat(37)}...`]) {
        expect(taskPairDisplaySessionLabel(auto, `Pair ${taskId} ${role}${ending}`)).toBe(taskPairSessionLabel(role));
      }
    }
  });
  it.each((['executor', 'auditor'] as const).flatMap((role) =>
    ['tsk_release.v1', 'tsk_release:v1', 'tsk_release_v1', 'tsk_release-v1', 'tsk_release.v1:rc_2-final', 'A0._:-Z'].flatMap((taskId) =>
      ['', ': 发布任务'].map((ending) => ({ role, taskId, ending })),
    ),
  ))('projects protocol ID $taskId role $role suffix "$ending"', ({ role, taskId, ending }) => {
    // Bind the legacy producer identifiers to the protocol, not a parallel test regex.
    expect(scanTaskPairMarkers(`<!-- IMCODES_TASK STARTED ${taskId} -->`).markers[0]?.taskId).toBe(taskId);
    expect(taskPairDisplaySessionLabel(auto, `Pair ${taskId} ${role}${ending}`)).toBe(taskPairSessionLabel(role));
    expect(taskPairDisplaySessionLabel('deck_custom', `Pair ${taskId} ${role}${ending}`)).toBe(`Pair ${taskId} ${role}${ending}`);
  });
  it('preserves custom Pair-style labels and non-generated session identities', () => {
    for (const label of ['Pair designer', 'Pair tsk_release/v1 executor: Custom', 'Pair 中文ID auditor: Custom', 'Pair tsk_x executor: custom title longer than the old producer allowed'.repeat(2), 'Pair tsk_x executor: ', 'Pair tsk_x executor\ncustom', ' Pair tsk_x executor: custom', 'Pair tsk_x editor: custom']) {
      expect(taskPairDisplaySessionLabel(auto, label)).toBe(label.trim());
    }
    expect(taskPairDisplaySessionLabel('deck_custom', 'Pair tsk_x executor: Custom')).toBe('Pair tsk_x executor: Custom');
    expect(taskPairDisplaySessionLabel(`${auto}x`, 'Pair tsk_x executor: Custom')).toBe('Pair tsk_x executor: Custom');
    expect(taskPairDisplaySessionLabel(auto, 'Pair auditor')).toBe('Pair auditor');
  });
  it('does not relabel an old session on reuse in the other role', () => {
    expect(taskPairDisplaySessionLabel(auto, 'Pair old-task executor: Old title')).toBe('Pair executor');
  });
});

describe('label authority without default-data rewriting', () => {
  it('uses live labels, respects explicit null/empty clears, then payload and watch fallback', () => {
    expect(taskPairResolveDisplaySessionLabel(auto, 'Snapshot', { label: 'New name' }, 'Watch')).toBe('New name');
    for (const label of [null, '']) {
      expect(taskPairResolveDisplaySessionLabel(auto, 'Snapshot', { label }, 'Watch')).toBeUndefined();
    }
    expect(taskPairResolveDisplaySessionLabel(auto, 'Snapshot', {}, 'Watch')).toBe('Snapshot');
    expect(taskPairResolveDisplaySessionLabel(auto, 'Snapshot', { label: undefined }, 'Watch')).toBe('Snapshot');
    expect(taskPairResolveDisplaySessionLabel(auto, undefined, {}, 'Watch')).toBe('Watch');
    expect(taskPairResolveDisplaySessionLabel(auto, undefined)).toBeUndefined();
  });
});
