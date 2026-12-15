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
  it('renders shortcut-btn-skills immediately before shortcut-btn-auto inside autoRef', () => {
    const skillsIdx = source.indexOf('data-testid="quick-skills-btn"');
    const autoIdx = source.indexOf('class={`shortcut-btn shortcut-btn-auto ${quickAutoModeClass}`}');
    expect(skillsIdx).toBeGreaterThan(-1);
    expect(autoIdx).toBeGreaterThan(-1);
    expect(skillsIdx).toBeLessThan(autoIdx);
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
    const autoGateIdx = source.lastIndexOf('{canQuickViewSupervision && <>', autoBtnIdx);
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

  it('Skills icon is inside shortcuts-model-supervision / autoRef immediately before Auto', () => {
    // Both controls share one wrapper so keyboard/focus positioning and the
    // left-of-Auto placement cannot drift across reloads.
    const skillsBlockIdx = source.indexOf('shortcut-btn-skills');
    const beforeSkills = source.slice(Math.max(0, skillsBlockIdx - 400), skillsBlockIdx);
    expect(beforeSkills).toContain('shortcuts-model');
    expect(beforeSkills).toContain('ref={autoRef}');
    const afterSkills = source.slice(skillsBlockIdx, skillsBlockIdx + 1800);
    expect(afterSkills.indexOf('shortcut-btn-auto')).toBeGreaterThan(0);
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
