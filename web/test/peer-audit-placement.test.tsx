/**
 * Static migration guards for the SessionControls Quick shortcut.
 *
 * These checks intentionally do NOT claim runtime behavior coverage. Real
 * placement, visibility, dialog dispatch, candidate scope, and error behavior
 * are mounted in components/SessionControls.test.tsx and
 * quick-agent-delegation.test.tsx. This file only prevents accidental source
 * reintroduction of the removed peer-audit-controller Quick path.
 *
 * @vitest-environment jsdom
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname, '..', 'src', 'components', 'SessionControls.tsx');
const source = readFileSync(SRC, 'utf8');

describe('SessionControls Quick static migration guards', () => {
  it('defines shortcut-btn-skills before .shortcuts-row and renders it on the left shortcuts bar', () => {
    const skillsIdx = source.indexOf('data-testid="quick-skills-btn"');
    const rowIdx = source.indexOf('return (<div class="shortcuts-row">');
    const metaIdx = source.indexOf('class={`shortcuts-meta-scroll', rowIdx);
    const autoIdx = source.indexOf('class={`shortcut-btn shortcut-btn-auto ${quickAutoModeClass}`}');
    expect(skillsIdx).toBeGreaterThan(-1);
    expect(rowIdx).toBeGreaterThan(skillsIdx);
    expect(metaIdx).toBeGreaterThan(rowIdx);
    expect(autoIdx).toBeGreaterThan(metaIdx);
    const leftRegion = source.slice(rowIdx, metaIdx);
    expect(leftRegion).toContain('{quickSkillsControl}');
    const rightRegion = source.slice(metaIdx);
    expect(rightRegion).not.toContain('quickSkillsControl');
    expect(rightRegion).not.toContain('data-testid="quick-skills-btn"');
  });

  it('Skills icon data-testid is quick-skills-btn and removes standalone peer-audit-icon from toolbar', () => {
    expect(source).toContain('data-testid="quick-skills-btn"');
    expect(source).toContain('class="shortcut-btn-skills-icon"');
    expect(source).not.toContain('data-testid="peer-audit-icon"');
    expect(source).not.toContain('shortcut-btn-peer-audit');
    expect(source).not.toContain("t('peerAuditQuick.iconLabel').slice(0, 1)");
  });

  it('moves Quick Audit inside menu-dropdown-auto gated by canQuickPeerAudit while keeping Quick Skills independent of Brain-only Auto gate', () => {
    const skillsBtnIdx = source.indexOf('data-testid="quick-skills-btn"');
    const autoBtnIdx = source.indexOf('class={`shortcut-btn shortcut-btn-auto ${quickAutoModeClass}`}');
    const autoMenuIdx = source.indexOf('class="menu-dropdown menu-dropdown-auto"');
    const peerMenuIdx = source.indexOf('data-testid="peer-audit-menu-item"', autoMenuIdx);
    const autoGateIdx = source.lastIndexOf('{canQuickViewSupervision && (', autoBtnIdx);
    expect(skillsBtnIdx).toBeLessThan(autoGateIdx);
    expect(autoGateIdx).toBeLessThan(autoBtnIdx);
    expect(autoMenuIdx).toBeGreaterThan(autoBtnIdx);
    expect(peerMenuIdx).toBeGreaterThan(autoMenuIdx);
    const beforePeerMenu = source.slice(autoMenuIdx, peerMenuIdx);
    expect(beforePeerMenu).toContain('{canQuickPeerAudit && (');
  });

  it('does not reintroduce the old Quick peer-audit controller call', () => {
    expect(source).toContain('QuickAgentDelegationDialog');
    expect(source).not.toContain('peerAuditApi.start');
  });

  it('places quickSkillsControl adjacent to targetMachineControl on the left and keeps shortcuts-model-supervision dedicated to supervision', () => {
    const rowIdx = source.indexOf('return (<div class="shortcuts-row">');
    const metaIdx = source.indexOf('class={`shortcuts-meta-scroll', rowIdx);
    const leftRegion = source.slice(rowIdx, metaIdx);
    expect(leftRegion).toContain('{targetMachineControl}\n              {quickSkillsControl}');
    expect(leftRegion).toContain('{targetMachineControl}\n            {quickSkillsControl}');
    const supervisionIdx = source.indexOf('shortcuts-model-supervision', metaIdx);
    expect(supervisionIdx).toBeGreaterThan(metaIdx);
    const supervisionBlock = source.slice(Math.max(metaIdx, supervisionIdx - 120), supervisionIdx + 300);
    expect(supervisionBlock).toContain('{canQuickViewSupervision && (');
    expect(supervisionBlock).not.toContain('quickSkillsControl');
    expect(supervisionBlock).not.toContain('shortcut-btn-skills');
  });

  it('does not mutate supervision Auto color/dot', () => {
    // Auto visual state remains derived only from supervision mode, not from
    // Quick delegation state. The active animation classes replaced the old
    // inline quickAutoColor variable.
    expect(source).toContain('const quickAutoModeClass = quickSupervisionMode === SUPERVISION_MODE.SUPERVISED');
    expect(source).toContain("? 'shortcut-btn-auto-supervised shortcut-btn-auto-active'");
    expect(source).toContain("? 'shortcut-btn-auto-audit shortcut-btn-auto-active'");
    expect(source).toContain(": 'shortcut-btn-auto-off'");
  });

});
