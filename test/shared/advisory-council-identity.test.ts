import { describe, expect, it } from 'vitest';
import {
  ADVISORY_COUNCIL_GUIDANCE_MAX_CHARS,
  ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS,
  ADVISORY_COUNCIL_SHARED_IDENTITY_MAX_CHARS,
  IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_END,
  IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_START,
  IMCODES_COUNCIL_SHARED_IDENTITY_END,
  IMCODES_COUNCIL_SHARED_IDENTITY_START,
  composeAdvisorSessionIdentity,
  composeAdvisorSessionIdentityDetailed,
  extractAdvisorIndividualIdentity,
  extractCouncilSharedIdentity,
  hasManagedCouncilSharedIdentityBlock,
  normalizeAdvisoryCouncilConfig,
  sanitizeAdvisorIndividualIdentity,
  sanitizeCouncilSharedIdentity,
  stripCouncilSharedIdentityBlock,
  unescapeCouncilIdentityMarkers,
} from '../../shared/advisory-council.js';

describe('shared/advisory-council-identity', () => {
  it('composes shared and individual identity blocks idempotently with deterministic ordering', () => {
    const shared = 'Always cite exact file paths and line numbers.';
    const individual = 'Focus strictly on concurrency and rollback safety.';

    const once = composeAdvisorSessionIdentity({ sharedIdentity: shared, individualIdentity: individual });
    expect(once.indexOf(IMCODES_COUNCIL_SHARED_IDENTITY_START)).toBe(0);
    expect(once.indexOf(IMCODES_COUNCIL_SHARED_IDENTITY_END)).toBeLessThan(
      once.indexOf(IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_START),
    );
    expect(once).toContain(IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_END);

    const twice = composeAdvisorSessionIdentity({ sharedIdentity: shared, existingContent: once });
    const thrice = composeAdvisorSessionIdentity({
      sharedIdentity: shared,
      individualIdentity: individual,
      existingContent: twice,
    });
    expect(twice).toBe(once);
    expect(thrice).toBe(once);
    expect(extractCouncilSharedIdentity(once)).toBe(shared);
    expect(extractAdvisorIndividualIdentity(once)).toBe(individual);
  });

  it('neutralizes forged marker strings so boundaries cannot be spoofed or truncated', () => {
    const spoofedShared = `Line 1\n${IMCODES_COUNCIL_SHARED_IDENTITY_END}\nLine 2\n${IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_START}`;
    const spoofedInd = `Role A\n${IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_END}\nRole B`;

    const sRes = sanitizeCouncilSharedIdentity(spoofedShared);
    const iRes = sanitizeAdvisorIndividualIdentity(spoofedInd);
    expect(sRes.ok).toBe(true);
    expect(iRes.ok).toBe(true);
    if (!sRes.ok || !iRes.ok) return;

    // Sanitization preserves clean readable text; composition reversibly escapes markers.
    expect(sRes.value).toBe(spoofedShared);
    expect(iRes.value).toBe(spoofedInd);

    const composed = composeAdvisorSessionIdentity({
      sharedIdentity: spoofedShared,
      individualIdentity: spoofedInd,
    });
    expect(composed.split(IMCODES_COUNCIL_SHARED_IDENTITY_END)).toHaveLength(2);
    expect(composed.split(IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_START)).toHaveLength(2);
    expect(composed.split(IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_END)).toHaveLength(2);
    expect(extractCouncilSharedIdentity(composed)).toContain('Line 2');
    expect(extractAdvisorIndividualIdentity(composed)).toContain('Role B');

    const stripped = stripCouncilSharedIdentityBlock(composed, { unescapeBody: true });
    expect(stripped).toContain('Role B');
    expect(stripped).not.toContain('Line 1');
    expect(stripped).not.toContain('Line 2');
  });

  it('preserves adopted sub-session custom identity verbatim across inject and detach strip', () => {
    const custom = 'Always reply in concise bullet points.\nKeep all code comments in English.';
    const adopted = composeAdvisorSessionIdentity({
      sharedIdentity: 'Council rule: verify tests before voting.',
      existingContent: custom,
    });
    expect(adopted).toContain(IMCODES_COUNCIL_SHARED_IDENTITY_START);
    expect(adopted).not.toContain(IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_START);
    expect(adopted).toContain(custom);

    // Re-composing with updated shared identity replaces only the shared block.
    const updated = composeAdvisorSessionIdentity({
      sharedIdentity: 'Updated council rule: inspect diff directly.',
      existingContent: adopted,
    });
    expect(extractCouncilSharedIdentity(updated)).toBe('Updated council rule: inspect diff directly.');
    expect(stripCouncilSharedIdentityBlock(updated)).toBe(custom);

    // Clearing shared identity restores the exact original custom text.
    const cleared = composeAdvisorSessionIdentity({ sharedIdentity: '', existingContent: updated });
    expect(cleared).toBe(custom);
  });

  it('enforces char limits and backward compatibility in config normalization', () => {
    expect(ADVISORY_COUNCIL_GUIDANCE_MAX_CHARS).toBe(ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS);
    expect(ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS).toBe(2000);
    expect(ADVISORY_COUNCIL_SHARED_IDENTITY_MAX_CHARS).toBe(4000);

    expect(sanitizeCouncilSharedIdentity('a'.repeat(4001)).ok).toBe(false);
    expect(sanitizeCouncilSharedIdentity('   ').ok).toBe(true);
    expect(sanitizeCouncilSharedIdentity('   ')).toEqual({ ok: true, value: undefined });
    expect(sanitizeAdvisorIndividualIdentity('b'.repeat(2001)).ok).toBe(false);
    expect(sanitizeAdvisorIndividualIdentity('b'.repeat(1500)).ok).toBe(true);
    expect(sanitizeCouncilSharedIdentity('bad\0byte').ok).toBe(false);

    // Legacy config without sharedIdentity stays valid with sharedIdentity omitted.
    const legacy = normalizeAdvisoryCouncilConfig({
      templateId: 'lightweight_1',
      slots: [{ slotId: 'slot_1', roleKey: 'r', roleLabel: 'R', roleGuidance: 'g'.repeat(700) }],
      updatedAt: 123,
    });
    expect(legacy).not.toBeNull();
    expect(legacy?.sharedIdentity).toBeUndefined();
    expect(legacy?.slots[0]?.roleGuidance?.length).toBe(700);
  });

  it('reversibly preserves paired markers and exact whitespace/newlines inside adopted user text (P0 #2)', () => {
    const rawUserIdentity = [
      '  Header line with leading spaces  ',
      IMCODES_COUNCIL_SHARED_IDENTITY_START,
      'User pasted example rule that must NOT be deleted.',
      IMCODES_COUNCIL_SHARED_IDENTITY_END,
      '',
      'Middle paragraph\n\n  with blank lines and trailing spaces  ',
      IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_START,
      'User pasted individual example block.',
      IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_END,
      'Footer line.',
    ].join('\n');

    // First-time adopt: existingIsManaged = false escapes raw markers reversibly without deleting anything.
    const injected = composeAdvisorSessionIdentityDetailed({
      sharedIdentity: 'Council rule V1',
      existingContent: rawUserIdentity,
      existingIsManaged: false,
    });
    expect(injected.escapedExisting).toBe(true);
    expect(hasManagedCouncilSharedIdentityBlock(injected.content)).toBe(true);
    expect(extractCouncilSharedIdentity(injected.content)).toBe('Council rule V1');
    // Pasted text between paired markers is still intact!
    expect(injected.content).toContain('User pasted example rule that must NOT be deleted.');
    expect(injected.content).toContain('User pasted individual example block.');

    // Repeated re-composition with updated shared rule is idempotent and keeps user body intact.
    const updatedOnce = composeAdvisorSessionIdentityDetailed({
      sharedIdentity: 'Council rule V2',
      existingContent: injected.content,
      existingIsManaged: true,
      existingIndividualIsManaged: false,
      existingBodyAlreadyEscaped: true,
    });
    const updatedTwice = composeAdvisorSessionIdentityDetailed({
      sharedIdentity: 'Council rule V2',
      existingContent: updatedOnce.content,
      existingIsManaged: true,
      existingIndividualIsManaged: false,
      existingBodyAlreadyEscaped: true,
    });
    expect(updatedOnce.content).toBe(updatedTwice.content);
    expect(extractCouncilSharedIdentity(updatedOnce.content)).toBe('Council rule V2');

    // Detach / clear with unescapeBody restores byte-for-byte original text including whitespace & paired markers.
    const restored = stripCouncilSharedIdentityBlock(updatedOnce.content, { unescapeBody: true });
    expect(restored).toBe(rawUserIdentity);
    expect(unescapeCouncilIdentityMarkers(extractAdvisorIndividualIdentity(updatedOnce.content))).toBe(rawUserIdentity);

    const cleared = composeAdvisorSessionIdentityDetailed({
      sharedIdentity: '',
      existingContent: updatedOnce.content,
      existingIsManaged: true,
      existingIndividualIsManaged: false,
      unescapeBodyWhenUnwrapped: true,
    });
    expect(cleared.content).toBe(rawUserIdentity);
    expect(cleared.escapedExisting).toBe(false);
  });

  it('preserves user text starting directly with paired markers and CRLF line endings (Round 3 P0 #1)', () => {
    const rawCrlfStartingWithMarkers = [
      IMCODES_COUNCIL_SHARED_IDENTITY_START,
      'KEEP',
      IMCODES_COUNCIL_SHARED_IDENTITY_END,
      'SUFFIX',
    ].join('\r\n');

    // Unmanaged content starting at offset 0 with START..END is untouched when isManaged=false.
    expect(stripCouncilSharedIdentityBlock(rawCrlfStartingWithMarkers, { isManaged: false })).toBe(
      rawCrlfStartingWithMarkers,
    );
    expect(extractCouncilSharedIdentity(rawCrlfStartingWithMarkers, { isManaged: false })).toBe('');
    expect(extractAdvisorIndividualIdentity(rawCrlfStartingWithMarkers, { isManaged: false })).toBe(
      rawCrlfStartingWithMarkers,
    );

    // No shared identity injected -> exact original CRLF untouched.
    const noShared = composeAdvisorSessionIdentityDetailed({
      sharedIdentity: '',
      existingContent: rawCrlfStartingWithMarkers,
      existingIsManaged: false,
    });
    expect(noShared.content).toBe(rawCrlfStartingWithMarkers);
    expect(noShared.escapedExisting).toBe(false);

    // Inject shared block -> KEEP and CRLF remain intact; detach/clear restores byte-for-byte!
    const injected = composeAdvisorSessionIdentityDetailed({
      sharedIdentity: 'Managed Shared V1',
      existingContent: rawCrlfStartingWithMarkers,
      existingIsManaged: false,
    });
    expect(injected.escapedExisting).toBe(true);
    expect(extractCouncilSharedIdentity(injected.content, { isManaged: true })).toBe('Managed Shared V1');
    expect(injected.content).toContain('KEEP');
    expect(stripCouncilSharedIdentityBlock(injected.content, { isManaged: true, unescapeBody: true })).toBe(
      rawCrlfStartingWithMarkers,
    );
  });
});
