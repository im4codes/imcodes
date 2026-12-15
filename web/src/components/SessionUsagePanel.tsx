import { useEffect, useMemo, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import { fetchUsageSummary, type UsageSummaryResponse } from '../api/usage-summary.js';
import { formatUsageNumber, formatUsageCost, formatUsageSharePercent } from '../util/usage-format.js';
import { bucketRowsByWeek, mergeUsageRowsBySession } from '../util/usage-group.js';
import { watchProjectionStore } from '../watch-projection.js';

interface Props {
  /** A session in the group to open on (main session, or one of its subs). */
  targetSessionName: string;
  onClose: () => void;
}

type Period = '7d' | '30d' | 'all';
type Breakdown = 'day' | 'week';

interface SessionMeta { title: string; badge: string; parent?: string; isSub: boolean; }

/**
 * Compact, in-session usage panel opened from the session footer. Scoped
 * STRICTLY to the current main session's group (that main + its sub-sessions —
 * never other groups), via the server `groupSession` filter. Shows the group
 * total for a chosen period, a by-day / by-week breakdown with the exact date
 * range, per-member usage, and a provider/model breakdown. Sessions are shown by
 * their friendly label (from the live session snapshot), not the raw deck_ name.
 */
export function SessionUsagePanel({ targetSessionName, onClose }: Props) {
  const { t } = useTranslation();
  const [data, setData] = useState<UsageSummaryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [period, setPeriod] = useState<Period>('30d');
  const [breakdown, setBreakdown] = useState<Breakdown>('day');

  // Session labels + group structure come from the live snapshot, so we show the
  // user's friendly names instead of raw session ids.
  const meta = useMemo(() => buildSessionMeta(), []);
  const root = useMemo(() => resolveGroupRoot(meta, targetSessionName), [meta, targetSessionName]);
  const range = useMemo(() => periodRange(period), [period]);
  const label = (name: string): string => meta.get(name)?.title || shortName(name);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    // Cross-server on purpose: a session can run on several machines and the
    // group's usage lives under one name across all of them. Duplicate per-server
    // rows are merged client-side (mergeUsageRowsBySession) so the member list
    // stays clean without hiding any machine's (e.g. this month's) data.
    fetchUsageSummary({ groupSession: root, from: range.from, to: range.to, limit: 500 })
      .then((res) => { if (!cancelled) setData(res); })
      .catch(() => { if (!cancelled) setError(t('sessionUsage.error')); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [root, range.from, range.to, t]);

  const members = useMemo(
    () => (data ? mergeUsageRowsBySession([...data.byMainSession, ...data.bySubSession]) : []),
    [data],
  );
  const byWeek = useMemo(() => (data ? bucketRowsByWeek(data.byDate) : []), [data]);
  const unknown = t('usageSummary.unknown');
  const total = data?.accountTotal;

  // Exact covered range: the server echoes from/to; for "all time" fall back to
  // the first/last day that actually has data so the number isn't a mystery.
  const coveredRange = useMemo(() => {
    if (range.from && range.to) return `${range.from} → ${range.to}`;
    const dates = (data?.byDate ?? []).map((r) => r.date).filter((d): d is string => !!d).sort();
    if (dates.length === 0) return t('sessionUsage.rangeAll');
    return `${dates[0]} → ${dates[dates.length - 1]}`;
  }, [range.from, range.to, data, t]);

  const panel = (
    <div class="session-usage-backdrop" onClick={onClose}>
      <div class="session-usage-panel" onClick={(e) => e.stopPropagation()}>
        <div class="session-usage-header">
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 14, fontWeight: 700, overflowWrap: 'anywhere' }}>{t('sessionUsage.title')}</div>
            <div style={{ fontSize: 12, color: 'var(--light-text-muted, #94a3b8)', overflowWrap: 'anywhere' }}>
              {label(root)}
              {meta.get(root)?.badge ? <span style={{ color: 'var(--light-text-muted, #64748b)' }}> · {meta.get(root)?.badge}</span> : null}
            </div>
          </div>
          <button class="btn btn-secondary" style={{ fontSize: 12, padding: '2px 8px' }} onClick={onClose} aria-label={t('sessionUsage.close')}>✕</button>
        </div>

        {/* Period selector + the exact date range it covers. */}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', marginBottom: 8 }}>
          {(['7d', '30d', 'all'] as Period[]).map((p) => (
            <Chip key={p} active={period === p} onClick={() => setPeriod(p)}>
              {t(`sessionUsage.period.${p}`)}
            </Chip>
          ))}
          <span style={{ fontSize: 11, color: 'var(--light-text-muted, #64748b)', marginLeft: 'auto' }}>{coveredRange}</span>
        </div>

        {loading ? (
          <div style={mutedStyle}>{t('common.loading')}</div>
        ) : error ? (
          <div style={{ ...mutedStyle, color: 'var(--light-danger, #f87171)' }}>{error}</div>
        ) : !total || total.factCount === 0 ? (
          <div style={mutedStyle}>{t('sessionUsage.empty')}</div>
        ) : (
          <>
            <div style={headlineStyle}>
              <div style={{ fontSize: 11, color: 'var(--light-text-muted, #94a3b8)' }}>{t('sessionUsage.group')}</div>
              <div style={{ fontSize: 26, fontWeight: 700, color: 'var(--light-text, #f8fafc)' }}>{formatUsageNumber(total.totalTokens)}</div>
              <div style={{ fontSize: 12, color: 'var(--light-text-muted, #94a3b8)', marginBottom: 8 }}>{formatUsageCost(total.costUsdMicros, unknown)}</div>
              {/* input/cache/output as separate tiles (each its own count +
                  share of the total) instead of one crammed inline line --
                  that line ran all three together with no visual separation
                  and no percentage, which made it hard to tell at a glance
                  how much of the total was cache vs fresh input. */}
              <div style={breakdownGridStyle}>
                <UsageBreakdownTile label={t('sessionUsage.input')} tokens={total.inputTokens} total={total.totalTokens} />
                <UsageBreakdownTile label={t('sessionUsage.cache')} tokens={total.cacheTokens} total={total.totalTokens} />
                <UsageBreakdownTile label={t('sessionUsage.output')} tokens={total.outputTokens} total={total.totalTokens} />
              </div>
            </div>

            {/* By day / by week. */}
            <div style={{ display: 'flex', gap: 6, margin: '12px 0 6px' }}>
              <Chip active={breakdown === 'day'} onClick={() => setBreakdown('day')}>{t('sessionUsage.byDay')}</Chip>
              <Chip active={breakdown === 'week'} onClick={() => setBreakdown('week')}>{t('sessionUsage.byWeek')}</Chip>
            </div>
            <RowList
              rows={breakdown === 'day'
                ? data!.byDate.map((r) => ({ label: r.date ?? r.key, tokens: r.totalTokens, cost: r.costUsdMicros }))
                : byWeek.map((w) => ({ label: weekRangeLabel(w.key), tokens: w.totals.totalTokens, cost: w.totals.costUsdMicros }))}
              unknown={unknown}
              emptyLabel={t('sessionUsage.empty')}
            />

            {/* Per-member (main + subs), shown by friendly label. */}
            <div style={sectionTitleStyle}>{t('sessionUsage.members')}</div>
            <RowList
              rows={members.map((m) => ({
                label: label(m.sessionName),
                sub: m.kind === 'sub' ? t('usageSummary.subSession') : t('usageSummary.mainSession'),
                tokens: m.totals.totalTokens,
                cost: m.totals.costUsdMicros,
                highlight: m.sessionName === targetSessionName,
              }))}
              unknown={unknown}
              emptyLabel={t('sessionUsage.empty')}
            />

            {/* Provider / model breakdown for the group. */}
            {data!.byProviderModel.length > 0 && (
              <>
                <div style={sectionTitleStyle}>{t('usageSummary.byProviderModel')}</div>
                <RowList
                  rows={data!.byProviderModel.map((r) => ({
                    label: `${r.provider ?? r.agentType ?? unknown} / ${r.model ?? unknown}`,
                    tokens: r.totalTokens,
                    cost: r.costUsdMicros,
                  }))}
                  unknown={unknown}
                  emptyLabel={t('sessionUsage.empty')}
                />
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
  // Floating sub-session windows create their own isolation/stacking context.
  // A fixed modal left under that ancestor is still painted below the app
  // chrome, which covered the Token title and close button on mobile.
  return typeof document === 'undefined' ? panel : createPortal(panel, document.body);
}

function RowList({ rows, unknown, emptyLabel }: {
  rows: { label: string; sub?: string; tokens: number; cost: number | null; highlight?: boolean }[];
  unknown: string;
  emptyLabel: string;
}) {
  if (rows.length === 0) return <div style={{ ...mutedStyle, padding: 10 }}>{emptyLabel}</div>;
  return (
    <div style={{ display: 'grid', gap: 5 }}>
      {rows.map((r, i) => (
        <div
          key={`${r.label}:${i}`}
          style={{ ...rowStyle, borderColor: r.highlight ? 'var(--light-info, #38bdf8)' : 'var(--light-border, #1f2937)' }}
        >
          <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            <span style={{ color: 'var(--light-text, #e2e8f0)', fontWeight: 600 }}>{r.label}</span>
            {r.sub ? <span style={{ color: 'var(--light-text-muted, #64748b)', fontSize: 11 }}> {r.sub}</span> : null}
          </span>
          <span style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
            <span style={{ fontWeight: 700 }}>{formatUsageNumber(r.tokens)}</span>
            <span style={{ color: 'var(--light-text-muted, #94a3b8)', fontSize: 11 }}> {formatUsageCost(r.cost, unknown)}</span>
          </span>
        </div>
      ))}
    </div>
  );
}

/** One input/cache/output tile: label, raw count, and its share of the total. */
function UsageBreakdownTile({ label, tokens, total }: { label: string; tokens: number; total: number }) {
  return (
    <div style={breakdownTileStyle}>
      <div style={{ fontSize: 11, color: 'var(--light-text-muted, #64748b)' }}>{label}</div>
      <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--light-text, #e2e8f0)' }}>{formatUsageNumber(tokens)}</div>
      <div style={{ fontSize: 11, color: 'var(--light-text-muted, #94a3b8)' }}>{formatUsageSharePercent(tokens, total)}</div>
    </div>
  );
}

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: preact.ComponentChildren }) {
  return (
    <button
      onClick={onClick}
      style={{
        fontSize: 12,
        padding: '3px 10px',
        borderRadius: 6,
        cursor: 'pointer',
        border: `1px solid ${active ? 'var(--light-border-strong, rgba(255, 255, 255, 0.22))' : 'var(--light-border, rgba(255, 255, 255, 0.10))'}`,
        background: active ? 'var(--light-bg-active, rgba(255, 255, 255, 0.10))' : 'transparent',
        color: active ? 'var(--light-text, #f8fafc)' : 'var(--light-text-muted, #94a3b8)',
      }}
    >
      {children}
    </button>
  );
}

/** Snapshot of session labels + group structure from the live projection store. */
function buildSessionMeta(): Map<string, SessionMeta> {
  const map = new Map<string, SessionMeta>();
  try {
    for (const s of watchProjectionStore.getSnapshot().sessions) {
      map.set(s.sessionName, {
        title: s.title,
        badge: s.agentBadge,
        parent: s.parentSessionName,
        isSub: s.isSubSession,
      });
    }
  } catch { /* snapshot unavailable — fall back to shortName */ }
  return map;
}

/** The group root = the target's parent when it's a sub, else the target itself. */
export function resolveGroupRoot(meta: Map<string, SessionMeta>, target: string): string {
  const m = meta.get(target);
  if (m?.isSub && m.parent && m.parent.trim()) return m.parent;
  return target;
}

export function periodRange(period: Period): { from?: string; to?: string } {
  if (period === 'all') return {};
  const days = period === '7d' ? 7 : 30;
  const now = new Date();
  const from = new Date(now);
  from.setDate(now.getDate() - days);
  return { from: toDateInput(from), to: toDateInput(now) };
}

function toDateInput(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** A week shown as its Monday→Sunday date range (unambiguous, unlike "当周"). */
function weekRangeLabel(mondayStr: string): string {
  const d = new Date(`${mondayStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 6);
  return `${mondayStr} → ${d.toISOString().slice(0, 10)}`;
}

/** Fallback compact label when a session isn't in the snapshot: strip deck_{proj}_. */
function shortName(sessionName: string): string {
  const m = /^deck_[^_]+_(.+)$/.exec(sessionName);
  return m ? m[1] : sessionName;
}

const mutedStyle = { color: 'var(--light-text-muted, #94a3b8)', fontSize: 13, padding: 20, textAlign: 'center' } as const;
const headlineStyle = { background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.045))', border: '1px solid var(--light-border, rgba(255, 255, 255, 0.12))', borderRadius: 8, padding: 12 } as const;
const sectionTitleStyle = { fontSize: 12, color: 'var(--light-text-muted, #94a3b8)', fontWeight: 600, margin: '14px 0 6px' } as const;
const rowStyle = {
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) auto',
  gap: 10,
  alignItems: 'center',
  border: '1px solid var(--light-border, rgba(255, 255, 255, 0.10))',
  borderRadius: 6,
  padding: '8px 10px',
  background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.04))',
} as const;
const breakdownGridStyle = { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 6 } as const;
const breakdownTileStyle = {
  border: '1px solid var(--light-border, rgba(255, 255, 255, 0.10))',
  borderRadius: 6,
  padding: '6px 4px',
  background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.04))',
  textAlign: 'center',
} as const;
