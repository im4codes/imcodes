import { Component, Fragment } from 'preact';
import type { ComponentChildren } from 'preact';
import { isChunkLoadFailure } from '../app-update.js';
import { recordErrorBoundaryCrash, safeBoundaryT } from './ErrorBoundary.js';

export interface TimelineItemErrorBoundaryProps {
  itemKey: string;
  resetKey?: string | number;
  eventType?: string;
  children: ComponentChildren;
}

interface TimelineItemErrorBoundaryState {
  error: Error | null;
  lastItemKey: string;
  lastResetKey: string | number | undefined;
}

export interface TimelineItemResetKeyInput {
  key: string;
  type?: string;
  event?: {
    eventId?: string;
    seq?: number | null;
    ts?: number | null;
  };
  text?: string;
  toolEvents?: readonly unknown[];
  linkedEvents?: readonly unknown[];
  statusItems?: readonly unknown[];
  taskPairMergedEvents?: readonly unknown[];
  heartbeatCount?: number;
  waitingCount?: number;
  ts?: number | null;
  lastTs?: number | null;
}

/**
 * Cheap scalar reset key for TimelineItemErrorBoundary (zero JSON.stringify
 * and zero deep traversal so it is safe on hot timeline render paths).
 */
export function computeTimelineItemErrorResetKey(item: TimelineItemResetKeyInput): string {
  const ev = item.event;
  return [
    item.key,
    item.type ?? '',
    ev?.eventId ?? '',
    ev?.seq ?? '',
    ev?.ts ?? '',
    item.lastTs ?? item.ts ?? '',
    item.text?.length ?? 0,
    item.toolEvents?.length ?? 0,
    item.linkedEvents?.length ?? 0,
    item.statusItems?.length ?? 0,
    item.taskPairMergedEvents?.length ?? 0,
    item.heartbeatCount ?? 0,
    item.waitingCount ?? 0,
  ].join(':');
}

/**
 * Runs a render callback inside a child component so synchronous throws inside
 * the callback itself are caught by an enclosing TimelineItemErrorBoundary
 * instead of executing eagerly in the parent list render.
 */
export function TimelineItemRenderSlot<T>({
  item,
  renderItem,
}: {
  item: T;
  renderItem: (item: T) => ComponentChildren;
}) {
  return <Fragment>{renderItem(item)}</Fragment>;
}

/**
 * Fine-grained error boundary for individual timeline messages/cards.
 * Returns children directly on the happy path (zero extra DOM nodes).
 */
export class TimelineItemErrorBoundary extends Component<
  TimelineItemErrorBoundaryProps,
  TimelineItemErrorBoundaryState
> {
  constructor(props: TimelineItemErrorBoundaryProps) {
    super(props);
    this.state = {
      error: null,
      lastItemKey: props.itemKey,
      lastResetKey: props.resetKey,
    };
  }

  static getDerivedStateFromError(error: Error): Partial<TimelineItemErrorBoundaryState> {
    return { error };
  }

  static getDerivedStateFromProps(
    nextProps: TimelineItemErrorBoundaryProps,
    prevState: TimelineItemErrorBoundaryState,
  ): Partial<TimelineItemErrorBoundaryState> | null {
    const scopeChanged = (
      nextProps.itemKey !== prevState.lastItemKey
      || nextProps.resetKey !== prevState.lastResetKey
    );
    if (!scopeChanged) return null;
    if (prevState.error !== null) {
      return {
        error: null,
        lastItemKey: nextProps.itemKey,
        lastResetKey: nextProps.resetKey,
      };
    }
    // Track the latest healthy key before children render so a throw on this
    // new key does not compare stale and immediately re-render in a loop.
    return {
      lastItemKey: nextProps.itemKey,
      lastResetKey: nextProps.resetKey,
    };
  }

  componentDidCatch(error: Error, errorInfo?: { componentStack?: string }) {
    recordErrorBoundaryCrash(error, errorInfo?.componentStack, '[TimelineItemErrorBoundary]');
  }

  render() {
    if (!this.state.error) {
      return this.props.children;
    }
    const chunkLoadFailure = isChunkLoadFailure(this.state.error);
    const detail = this.state.error?.message ? String(this.state.error.message) : String(this.state.error);
    return (
      <div
        class="chat-item-error-fallback"
        role="alert"
        data-testid="timeline-item-error-fallback"
        data-item-key={this.props.itemKey}
        data-event-type={this.props.eventType}
      >
        <div class="chat-item-error-fallback-row">
          <span class="chat-item-error-fallback-msg">
            {chunkLoadFailure
              ? safeBoundaryT('appUpdate.error_reload_message', 'App updated — reload to continue')
              : safeBoundaryT('chat.item_render_error', 'Failed to render this message')}
          </span>
          <button
            type="button"
            class={`chat-item-error-fallback-btn${chunkLoadFailure ? ' is-reload' : ''}`}
            onClick={() => (chunkLoadFailure ? window.location.reload() : this.setState({ error: null }))}
          >
            {chunkLoadFailure
              ? safeBoundaryT('appUpdate.reload', 'Reload')
              : safeBoundaryT('appUpdate.retry', 'Retry')}
          </button>
        </div>
        {!chunkLoadFailure && detail && (
          <div class="chat-item-error-fallback-detail">{detail.slice(0, 180)}</div>
        )}
      </div>
    );
  }
}
