import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  EDGE_LOCAL_PANEL_PLACEHOLDERS,
  EDGE_LOCAL_PANEL_TEMPLATE_PATH,
  renderEdgeLocalPanelTemplate,
} from '../../scripts/sync-edge-local-panel-assets.mjs';

describe('edge local panel template sync', () => {
  it('matches renderLocalPanelPage output byte-for-byte with unique placeholders', async () => {
    const generated = await renderEdgeLocalPanelTemplate();
    const committed = readFileSync(EDGE_LOCAL_PANEL_TEMPLATE_PATH, 'utf8');
    expect(committed).toBe(generated);
    for (const placeholder of Object.values(EDGE_LOCAL_PANEL_PLACEHOLDERS)) {
      expect(committed.split(placeholder)).toHaveLength(2);
    }
    expect(committed).not.toContain('\r');
    expect(committed).not.toMatch(/__name\(|__publicField|__defProp/u);
  });
});
