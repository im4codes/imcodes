export const QUICK_DATA_ENTRY_MAX_LENGTH = 500;
export const QUICK_DATA_HISTORY_MAX = 200;
export const QUICK_DATA_CUSTOM_LIST_MAX = 200;

/**
 * Check whether a quick-data text entry is within the server-side UTF-16 length limit.
 * Entries longer than 500 UTF-16 code units stay device-local and are excluded from sync.
 */
export function isSyncableQuickDataEntry(text: string): boolean {
  return text.length <= QUICK_DATA_ENTRY_MAX_LENGTH;
}
