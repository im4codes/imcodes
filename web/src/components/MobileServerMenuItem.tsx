import type { JSX } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { SharedStateSummary } from '../tab-sharing-ui.js';
import type { SharedPresenceState, UnifiedServerItem } from '../unified-server-projection.js';
import { PushStatusBadge } from './PushStatusBadge.js';
import { SharedStateIndicator } from './SharedStateIndicator.js';

const COMPACT_FONT_SIZE = '11px';
let measurementContext: CanvasRenderingContext2D | null | undefined;
const fittedLabelCache = new Map<string, { text: string; compact: boolean }>();

function shortenName(name: string, fits: (candidate: string) => boolean): string {
  const characters = Array.from(name);
  let shortened = name;
  let min = 2;
  let max = characters.length - 1;
  while (min <= max) {
    const count = Math.floor((min + max) / 2);
    const prefix = Math.ceil(count / 2);
    const suffix = count - prefix;
    const candidate = `${characters.slice(0, prefix).join('')}...${characters.slice(-suffix).join('')}`;
    if (fits(candidate)) {
      shortened = candidate;
      min = count + 1;
    } else {
      max = count - 1;
    }
  }
  return shortened;
}

interface MobileServerMenuItemProps {
  server: Pick<UnifiedServerItem, 'id' | 'name' | 'remark' | 'isSharedIn'>;
  presence: SharedPresenceState;
  active?: boolean;
  pinned?: boolean;
  returnHint?: boolean;
  pushEnabled: boolean;
  sharedOut?: SharedStateSummary | null;
  onPrewarm?: () => void;
  onClick: () => void;
  onContextMenu: (event: JSX.TargetedMouseEvent<HTMLButtonElement>) => void;
}

export function MobileServerMenuItem({
  server, presence, active, pinned, returnHint, pushEnabled, sharedOut, onPrewarm, onClick, onContextMenu,
}: MobileServerMenuItemProps) {
  const { t } = useTranslation();
  const { id, name, remark: rawRemark, isSharedIn } = server;
  const remark = rawRemark?.trim() || null;
  const labelRef = useRef<HTMLSpanElement>(null);
  const [fitted, setFitted] = useState({ name, text: name, compact: false });

  useLayoutEffect(() => {
    const label = labelRef.current;
    const button = label?.parentElement;
    if (!label || !button) return;
    let rafId = 0;
    const fit = () => {
      const width = label.getBoundingClientRect().width;
      if (width <= 0) return;
      const { fontStyle, fontWeight, fontFamily, fontSize } = getComputedStyle(button);
      const cacheKey = `${name}\0${fontStyle}\0${fontWeight}\0${fontSize}\0${fontFamily}\0${Math.round(width * 2)}`;
      const cached = fittedLabelCache.get(cacheKey);
      if (cached) {
        setFitted((previous) => previous.name === name && previous.text === cached.text && previous.compact === cached.compact
          ? previous : { name, text: cached.text, compact: cached.compact });
        return;
      }
      if (measurementContext === undefined) measurementContext = document.createElement('canvas').getContext('2d');
      const context = measurementContext;
      if (!context) return;

      const text = name.replace(/[\t\n\f\r ]+/g, ' ').replace(/^ | $/g, '');
      const fits = (candidate: string) => context.measureText(candidate).width <= width;
      context.font = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`;
      const compact = !fits(text);
      let display = name;
      if (compact) {
        context.font = `${fontStyle} ${fontWeight} ${COMPACT_FONT_SIZE} ${fontFamily}`;
        if (!fits(text)) display = shortenName(text, fits);
      }
      if (fittedLabelCache.size >= 512) {
        const oldestKey = fittedLabelCache.keys().next().value;
        if (oldestKey !== undefined) fittedLabelCache.delete(oldestKey);
      }
      fittedLabelCache.set(cacheKey, { text: display, compact });
      setFitted((previous) => previous.name === name && previous.text === display && previous.compact === compact
        ? previous : { name, text: display, compact });
    };
    const scheduleFit = () => {
      if (typeof requestAnimationFrame === 'undefined') {
        fit();
        return;
      }
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        fit();
      });
    };
    scheduleFit();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleFit);
    observer?.observe(label);
    return () => {
      if (rafId && typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(rafId);
      observer?.disconnect();
    };
  }, [name]);

  const presenceLabel = presence === 'online'
    ? t('server.online', { defaultValue: 'Online' })
    : presence === 'offline'
      ? t('server.offline', { defaultValue: 'Offline' })
      : t('server.status_unknown', { defaultValue: 'Status unknown' });
  const presenceSymbol = presence === 'online' ? '●' : presence === 'offline' ? '○' : '◌';
  const current = fitted.name === name ? fitted : { text: name, compact: false };
  const accessibleName = remark ? `${name} — ${remark}` : name;

  return (
    <button
      type="button"
      class={`mobile-server-menu-item mobile-server-menu-server${remark ? ' has-remark' : ''}${active ? ' active' : ''}${pinned ? ' pinned' : ''}${returnHint ? ' server-return-hint' : ''}`}
      data-server-id={id}
      data-shared-in={String(isSharedIn)}
      aria-label={accessibleName}
      aria-current={active ? 'true' : undefined}
      title={accessibleName}
      onPointerDown={(e) => { if (e.pointerType !== 'touch') onPrewarm?.(); }}
      onMouseEnter={onPrewarm}
      onFocus={onPrewarm}
      onClick={onClick}
      onContextMenu={onContextMenu}
    >
      <span class="mobile-server-menu-badges mobile-server-menu-badges-left">
        <span class={`mobile-server-menu-dot mobile-server-menu-dot-${presence}`} title={presenceLabel} aria-label={presenceLabel}>
          {presenceSymbol}
        </span>
        {!isSharedIn && <PushStatusBadge enabled={pushEnabled} variant="inline" />}
      </span>
      <span class="mobile-server-menu-text">
        <span class="mobile-server-menu-name" ref={labelRef} style={current.compact ? { fontSize: COMPACT_FONT_SIZE } : undefined}>
          {current.text}
        </span>
        {remark && (
          <span class="mobile-server-menu-remark server-remark-subtitle" title={remark}>
            {remark}
          </span>
        )}
      </span>
      {(isSharedIn || sharedOut) && (
        <span class="mobile-server-menu-badges mobile-server-menu-badges-right">
          {isSharedIn
            ? <SharedStateIndicator variant="shared-in" iconOnly />
            : <SharedStateIndicator state={sharedOut} variant="shared-out" iconOnly />}
        </span>
      )}
    </button>
  );
}
