export type I18nLocaleSource = {
  resolvedLanguage?: string;
  language?: string;
};

export function resolveI18nLocale(i18n: I18nLocaleSource | undefined): string | undefined {
  return i18n?.resolvedLanguage || i18n?.language || undefined;
}

// Construct Intl.DateTimeFormat once per (variant, locale) pair.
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
const CHAT_SHORT_TIME_FORMAT_OPTIONS: Intl.DateTimeFormatOptions = {
  hour: '2-digit',
  minute: '2-digit',
};
const CHAT_MONTH_DAY_TIME_FORMAT_OPTIONS: Intl.DateTimeFormatOptions = {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
};
const CHAT_MEDIUM_DATE_TIME_FORMAT_OPTIONS: Intl.DateTimeFormatOptions = {
  dateStyle: 'medium',
  timeStyle: 'short',
};
const chatDateTimeFormatterCache = new Map<string, Intl.DateTimeFormat>();

type ChatDateTimeVariant = 't' | 'd' | 'hm' | 'mdhm' | 'med';

const CHAT_DATE_TIME_OPTIONS_BY_VARIANT: Record<ChatDateTimeVariant, Intl.DateTimeFormatOptions> = {
  t: CHAT_TIME_FORMAT_OPTIONS,
  d: CHAT_DATE_TIME_FORMAT_OPTIONS,
  hm: CHAT_SHORT_TIME_FORMAT_OPTIONS,
  mdhm: CHAT_MONTH_DAY_TIME_FORMAT_OPTIONS,
  med: CHAT_MEDIUM_DATE_TIME_FORMAT_OPTIONS,
};

function chatDateTimeFormatter(locale: string | undefined, variant: ChatDateTimeVariant): Intl.DateTimeFormat {
  const key = `${variant}:${locale ?? ''}`;
  const cached = chatDateTimeFormatterCache.get(key);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat(locale, CHAT_DATE_TIME_OPTIONS_BY_VARIANT[variant]);
  chatDateTimeFormatterCache.set(key, formatter);
  return formatter;
}

export function formatChatDateTime(ts: number, now = Date.now(), locale?: string): string {
  const date = new Date(ts);
  const today = new Date(now);
  const isToday = date.getFullYear() === today.getFullYear()
    && date.getMonth() === today.getMonth()
    && date.getDate() === today.getDate();
  return chatDateTimeFormatter(locale, isToday ? 't' : 'd').format(date);
}

export function formatChatShortTime(ts: number, locale?: string): string {
  return chatDateTimeFormatter(locale, 'hm').format(new Date(ts));
}

export function formatChatMonthDayTime(ts: number, locale?: string): string {
  return chatDateTimeFormatter(locale, 'mdhm').format(new Date(ts));
}

export function formatChatMediumDateTime(ts: number, locale?: string): string {
  return chatDateTimeFormatter(locale, 'med').format(new Date(ts));
}

export function __getChatDateTimeFormatterCacheSizeForTests(): number {
  return chatDateTimeFormatterCache.size;
}

export function __resetChatDateTimeFormatterCacheForTests(): void {
  chatDateTimeFormatterCache.clear();
}
