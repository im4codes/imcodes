import type { LocalAutomationScanRegion } from '@shared/local-automation.js';

export interface ScanRegionEditorProps {
  scanRegion: LocalAutomationScanRegion;
  onChange: (next: LocalAutomationScanRegion) => void;
  t: (key: string) => string;
}

function clampRect(next: { x: number; y: number; w: number; h: number }): Extract<LocalAutomationScanRegion, { kind: 'rect' }> {
  const x = Math.max(0, Math.min(0.99, Number.isFinite(next.x) ? next.x : 0));
  const y = Math.max(0, Math.min(0.99, Number.isFinite(next.y) ? next.y : 0));
  const w = Math.max(0.01, Math.min(1 - x, Number.isFinite(next.w) ? next.w : 1 - x));
  const h = Math.max(0.01, Math.min(1 - y, Number.isFinite(next.h) ? next.h : 1 - y));
  return {
    kind: 'rect',
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    w: Number(w.toFixed(4)),
    h: Number(h.toFixed(4)),
  };
}

export function ScanRegionEditor({ scanRegion, onChange, t }: ScanRegionEditorProps) {
  if (scanRegion.kind === 'bottom_percent' || scanRegion.kind === 'top_percent') {
    return (
      <div class="la-subpanel la-mt-sm">
        <label class="la-field">
          <span>{t('local_automation.scan_percent')}</span>
          <input
            type="number"
            min="1"
            max="100"
            class="settings-input la-tabular"
            value={scanRegion.percent}
            onInput={(e) => {
              const percent = Math.max(1, Math.min(100, Number((e.currentTarget as HTMLInputElement).value) || 15));
              onChange(
                scanRegion.kind === 'top_percent'
                  ? { kind: 'top_percent', percent }
                  : { kind: 'bottom_percent', percent },
              );
            }}
          />
        </label>
      </div>
    );
  }

  if (scanRegion.kind === 'rect') {
    return (
      <div class="la-subpanel la-mt-sm" data-testid="la-rect-inputs">
        <div class="la-field-grid">
          <label class="la-field">
            <span>{t('local_automation.region_x')}</span>
            <input
              type="number"
              min="0"
              max="0.99"
              step="0.01"
              class="settings-input la-tabular"
              data-testid="la-rect-x"
              value={scanRegion.x}
              onInput={(e) => onChange(clampRect({ ...scanRegion, x: Number((e.currentTarget as HTMLInputElement).value) }))}
            />
          </label>
          <label class="la-field">
            <span>{t('local_automation.region_y')}</span>
            <input
              type="number"
              min="0"
              max="0.99"
              step="0.01"
              class="settings-input la-tabular"
              data-testid="la-rect-y"
              value={scanRegion.y}
              onInput={(e) => onChange(clampRect({ ...scanRegion, y: Number((e.currentTarget as HTMLInputElement).value) }))}
            />
          </label>
          <label class="la-field">
            <span>{t('local_automation.region_w')}</span>
            <input
              type="number"
              min="0.01"
              max="1"
              step="0.01"
              class="settings-input la-tabular"
              data-testid="la-rect-w"
              value={scanRegion.w}
              onInput={(e) => onChange(clampRect({ ...scanRegion, w: Number((e.currentTarget as HTMLInputElement).value) }))}
            />
          </label>
          <label class="la-field">
            <span>{t('local_automation.region_h')}</span>
            <input
              type="number"
              min="0.01"
              max="1"
              step="0.01"
              class="settings-input la-tabular"
              data-testid="la-rect-h"
              value={scanRegion.h}
              onInput={(e) => onChange(clampRect({ ...scanRegion, h: Number((e.currentTarget as HTMLInputElement).value) }))}
            />
          </label>
        </div>
      </div>
    );
  }

  return null;
}
