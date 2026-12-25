import { useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  DELIVERABLE_ITEM_KINDS,
  isSafeDeliverableUrl,
  type DeliverableItem,
  type DeliverableRecord,
} from '@shared/deliverables.js';
import { formatByteSize } from '../util/byte-size.js';
import {
  isDeliverableItemQuotable,
  isDeliverableQuotable,
} from '../util/deliverable-quote.js';
import { FileTypeIcon } from './FileTypeIcon.js';
import { CloudDocsGlyphIcon } from './CloudDocsGlyphIcon.js';

export interface DeliverableItemGlyphProps {
  item: DeliverableItem;
}

export function DeliverableItemGlyph({ item }: DeliverableItemGlyphProps) {
  if (item.kind === DELIVERABLE_ITEM_KINDS.CLOUD_DOC) {
    return <CloudDocsGlyphIcon size={14} />;
  }
  if (item.kind === DELIVERABLE_ITEM_KINDS.URL) {
    return <span class="deliverable-url-glyph" aria-hidden="true">↗</span>;
  }
  return <FileTypeIcon name={item.name} isDir={item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_DIR} />;
}

export interface DeliverableInlineCapsulesProps {
  deliverables: readonly DeliverableRecord[];
  onOpenItem: (item: DeliverableItem, deliverable: DeliverableRecord, mode: 'preview' | 'reveal' | 'download') => void;
  onTogglePin: (deliverable: DeliverableRecord) => void;
  onOpenInPanel: (deliverable: DeliverableRecord) => void;
  onQuoteDeliverable?: (deliverable: DeliverableRecord) => void;
  onQuoteItem?: (item: DeliverableItem, deliverable: DeliverableRecord) => void;
  mutating?: boolean;
  embedded?: boolean;
}

export function DeliverableInlineCapsules({
  deliverables,
  onOpenItem,
  onTogglePin,
  onOpenInPanel,
  onQuoteDeliverable,
  onQuoteItem,
  mutating = false,
  embedded = false,
}: DeliverableInlineCapsulesProps) {
  const { t } = useTranslation();
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());

  if (deliverables.length === 0) return null;

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div
      class={`deliverable-capsule-row${embedded ? ' is-embedded' : ''}`}
      data-testid="deliverable-capsule-row"
      data-copy-ignore="true"
      onClick={(e) => e.stopPropagation()}
    >
      {deliverables.map((rec) => {
        const expanded = expandedIds.has(rec.id);
        const isBundle = rec.items.length > 1;
        const primaryItem = rec.items[0];
        const singleSize = !isBundle && typeof primaryItem?.sizeBytes === 'number'
          ? formatByteSize(primaryItem.sizeBytes)
          : null;
        const isSafeSingleUrl = !primaryItem || primaryItem.kind !== DELIVERABLE_ITEM_KINDS.URL
          || (primaryItem.targetUrl ? isSafeDeliverableUrl(primaryItem.targetUrl) : false);
        const cardQuotable = isDeliverableQuotable(rec);

        if (!expanded) {
          return (
            <div
              key={rec.id}
              class={`deliverable-capsule${rec.pinned ? ' is-pinned' : ''}`}
              data-testid="deliverable-capsule"
              data-deliverable-id={rec.id}
            >
              <button
                type="button"
                class="deliverable-capsule-toggle"
                aria-expanded={false}
                onClick={() => toggleExpand(rec.id)}
                title={rec.summary || rec.title}
              >
                <span class="deliverable-capsule-icon" aria-hidden="true">
                  {rec.pinned ? '⭐' : '📦'}
                </span>
                <span class="deliverable-capsule-title">{rec.title}</span>
                <span class="deliverable-capsule-meta">
                  {' · '}
                  {isBundle
                    ? t('deliverables.fileCount', { count: rec.items.length })
                    : (singleSize ?? t(`deliverables.kind_${primaryItem?.kind ?? 'local_file'}`))}
                </span>
                <span class="deliverable-capsule-caret" aria-hidden="true">▾</span>
              </button>
              {onQuoteDeliverable && (
                <button
                  type="button"
                  class="deliverable-capsule-quote-btn"
                  data-testid="deliverable-capsule-quote-btn"
                  disabled={!cardQuotable}
                  title={t('deliverables.quoteDeliverable')}
                  aria-label={t('deliverables.quoteDeliverable')}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!cardQuotable) return;
                    onQuoteDeliverable(rec);
                  }}
                >
                  💬
                </button>
              )}
              {!isBundle && primaryItem && isSafeSingleUrl && !(
                (primaryItem.kind === DELIVERABLE_ITEM_KINDS.LOCAL_FILE || primaryItem.kind === DELIVERABLE_ITEM_KINDS.LOCAL_DIR)
                && !primaryItem.serverId
              ) && (
                <button
                  type="button"
                  class="deliverable-capsule-preview-btn"
                  onClick={() => onOpenItem(primaryItem, rec, 'preview')}
                >
                  {t('deliverables.preview')}
                </button>
              )}
            </div>
          );
        }

        return (
          <div
            key={rec.id}
            class={`deliverable-expanded-card${rec.pinned ? ' is-pinned' : ''}`}
            data-testid="deliverable-expanded-card"
            data-deliverable-id={rec.id}
          >
            <div class="deliverable-expanded-head">
              <div class="deliverable-expanded-heading">
                <span class="deliverable-capsule-icon" aria-hidden="true">{rec.pinned ? '⭐' : '📦'}</span>
                <strong>{rec.title}</strong>
                {isBundle && (
                  <span class="deliverable-count-badge">
                    {t('deliverables.fileCount', { count: rec.items.length })}
                  </span>
                )}
              </div>
              <button
                type="button"
                class="deliverable-action-btn"
                aria-expanded={true}
                onClick={() => toggleExpand(rec.id)}
              >
                {t('deliverables.collapse')} ▴
              </button>
            </div>

            {rec.summary && <p class="deliverable-expanded-summary">{rec.summary}</p>}

            {rec.tags.length > 0 && (
              <div class="deliverable-tags">
                {rec.tags.map((tag) => (
                  <span key={tag} class="deliverable-tag">#{tag}</span>
                ))}
              </div>
            )}

            <ul class="deliverable-expanded-items">
              {rec.items.map((item) => {
                const isUrl = item.kind === DELIVERABLE_ITEM_KINDS.URL;
                const urlSafe = !isUrl || Boolean(item.targetUrl && isSafeDeliverableUrl(item.targetUrl));
                const isLocal = item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_FILE
                  || item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_DIR;
                const isLocalFile = item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_FILE;
                // Check the item's own persisted serverId (never fall back to parent rec.serverId).
                const missingServer = isLocal && !item.serverId;
                const itemQuotable = isDeliverableItemQuotable(item);
                const showLocalBtns = isLocal && !missingServer;
                return (
                  <li key={item.id} class="deliverable-expanded-item">
                    <button
                      type="button"
                      class="deliverable-item-open"
                      disabled={!urlSafe || missingServer}
                      title={missingServer
                        ? t('deliverables.serverMissing')
                        : (item.targetPath ?? item.targetUrl ?? item.cloudDocId ?? item.name)}
                      onClick={() => {
                        if (!urlSafe || missingServer) return;
                        onOpenItem(item, rec, 'preview');
                      }}
                    >
                      <span class="deliverable-item-icon"><DeliverableItemGlyph item={item} /></span>
                      <span class="deliverable-item-text">
                        <span class="deliverable-item-name">{item.name}</span>
                        {item.note && <span class="deliverable-item-note">{item.note}</span>}
                        {missingServer && <span class="deliverable-item-note">{t('deliverables.serverMissing')}</span>}
                      </span>
                      {typeof item.sizeBytes === 'number' && (
                        <span class="deliverable-item-size">{formatByteSize(item.sizeBytes)}</span>
                      )}
                    </button>
                    {(showLocalBtns || Boolean(onQuoteItem)) && (
                      <div class="deliverable-item-btns">
                        {onQuoteItem && (
                          <button
                            type="button"
                            class="deliverable-mini-btn"
                            data-testid="deliverable-item-quote-btn"
                            disabled={!itemQuotable}
                            title={t('deliverables.quoteItem')}
                            aria-label={t('deliverables.quoteItem')}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (!itemQuotable) return;
                              onQuoteItem(item, rec);
                            }}
                          >💬</button>
                        )}
                        {showLocalBtns && isLocalFile && (
                          <button
                            type="button"
                            class="deliverable-mini-btn"
                            title={t('deliverables.download')}
                            aria-label={t('deliverables.download')}
                            onClick={() => onOpenItem(item, rec, 'download')}
                          >⬇</button>
                        )}
                        {showLocalBtns && (
                          <button
                            type="button"
                            class="deliverable-mini-btn"
                            title={t('deliverables.revealInFolder')}
                            aria-label={t('deliverables.revealInFolder')}
                            onClick={() => onOpenItem(item, rec, 'reveal')}
                          >📂</button>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>

            <div class="deliverable-expanded-foot">
              {onQuoteDeliverable && (
                <button
                  type="button"
                  class="deliverable-action-btn"
                  data-testid="deliverable-quote-btn"
                  disabled={!cardQuotable}
                  title={t('deliverables.quoteDeliverable')}
                  onClick={() => {
                    if (!cardQuotable) return;
                    onQuoteDeliverable(rec);
                  }}
                >
                  💬 {t('common.quote')}
                </button>
              )}
              <button
                type="button"
                class="deliverable-action-btn"
                disabled={mutating}
                onClick={() => onTogglePin(rec)}
              >
                {rec.pinned ? `★ ${t('deliverables.unpin')}` : `☆ ${t('deliverables.pin')}`}
              </button>
              <button
                type="button"
                class="deliverable-action-btn"
                onClick={() => onOpenInPanel(rec)}
              >
                {t('deliverables.openInPanel')}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
