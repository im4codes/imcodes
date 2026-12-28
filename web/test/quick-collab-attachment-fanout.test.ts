import { describe, expect, it } from 'vitest';
import {
  buildQuickCollabOriginAttachments,
  formatQuickCollabAttachmentRefs,
  injectAttachmentRefsIntoDisplayText,
  prependAttachmentRefsToBody,
} from '../src/util/quick-collab-attachment-fanout.js';

describe('quick-collab lightweight origin attachment helpers', () => {
  const atts = [
    { seq: 1, path: '/host/uploads/a1/shot.png', name: 'shot.png', id: 'att_1' },
    { seq: 2, path: '/host/uploads/a2/spec.pdf', name: 'spec.pdf', id: 'att_2' },
  ];

  it('formats sequential attachment tags', () => {
    expect(formatQuickCollabAttachmentRefs(atts)).toBe(
      '#1:(/host/uploads/a1/shot.png) #2:(/host/uploads/a2/spec.pdf)',
    );
  });

  it('prepends attachment refs for both text and pure-image sends', () => {
    expect(prependAttachmentRefsToBody('check this', atts)).toBe(
      '#1:(/host/uploads/a1/shot.png) #2:(/host/uploads/a2/spec.pdf) check this',
    );
    expect(prependAttachmentRefsToBody('', atts)).toBe(
      '#1:(/host/uploads/a1/shot.png) #2:(/host/uploads/a2/spec.pdf)',
    );
  });

  it('keeps leading mention capsule at start of displayText for both text and pure-image sends', () => {
    expect(
      injectAttachmentRefsIntoDisplayText('@(srv-b/deck_b_brain)-(b) check this', 'check this', atts),
    ).toBe('@(srv-b/deck_b_brain)-(b) #1:(/host/uploads/a1/shot.png) #2:(/host/uploads/a2/spec.pdf) check this');

    expect(
      injectAttachmentRefsIntoDisplayText('@(all/all)-(all)', '', atts),
    ).toBe('@(all/all)-(all) #1:(/host/uploads/a1/shot.png) #2:(/host/uploads/a2/spec.pdf)');
  });

  it('builds lightweight originAttachments metadata without file bytes', () => {
    expect(buildQuickCollabOriginAttachments(atts)).toEqual([
      { seq: 1, path: '/host/uploads/a1/shot.png', name: 'shot.png', attachmentId: 'att_1' },
      { seq: 2, path: '/host/uploads/a2/spec.pdf', name: 'spec.pdf', attachmentId: 'att_2' },
    ]);
  });
});
