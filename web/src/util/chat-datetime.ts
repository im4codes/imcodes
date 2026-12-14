export type I18nLocaleSource = {
  resolvedLanguage?: string;
  language?: string;
};

export function resolveI18nLocale(i18n: I18nLocaleSource | undefined): string | undefined {
  return i18n?.resolvedLanguage || i18n?.language || undefined;
}

// Construct Intl.DateTimeFormat once per (locale, withDate) pair.
const CHAT_TIME_FORMAT_OPTIONS: Intl.DateTimeFormatOptions = {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
};
const CHAT_DATE_TIME_FORMAT_OPTIONS: Intl.DateTimeFormatOptions = {
  month: 'short',
  day: 'numeric',
  ...CHAT_TIME_FORMAT_OPTIONS,
};
const chatDateTimeFormatterCache = new Map<string, Intl.DateTimeFormat>();

function chatDateTimeFormatter(locale: string | undefined, withDate: boolean): Intl.DateTimeFormat {
  const key = `${withDate ? 'd' : 't'}:${locale ?? ''}`;
  const cached = chatDateTimeFormatterCache.get(key);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat(
    locale,
    withDate ? CHAT_DATE_TIME_FORMAT_OPTIONS : CHAT_TIME_FORMAT_OPTIONS,
  );
  chatDateTimeFormatterCache.set(key, formatter);
  return formatter;
}

export function formatChatDateTime(ts: number, now = Date.now(), locale?: string): string {
  const date = new Date(ts);
  const today = new Date(now);
  const isToday = date.getFullYear() === today.getFullYear()
    && date.getMonth() === today.getMonth()
    && date.getDate() === today.getDate();
  return chatDateTimeFormatter(locale, !isToday).format(date);
}
