import { describe, expect, it } from 'vitest';
import { extractQuoteSummaryLine, splitLeadingUserQuotes } from '../src/user-quoted-message.js';

describe('splitLeadingUserQuotes', () => {
  it('splits a single-line quote from the user reply', () => {
    const res = splitLeadingUserQuotes('> quoted text\n\nmy actual reply');
    expect(res).toEqual({
      quotes: ['quoted text'],
      body: 'my actual reply',
    });
  });

  it('splits a multi-line quote while preserving inner blank lines', () => {
    const res = splitLeadingUserQuotes('> line one\n>\n> line three\n\nactual reply');
    expect(res).toEqual({
      quotes: ['line one\n\nline three'],
      body: 'actual reply',
    });
  });

  it('splits multiple quote blocks separated by blank lines', () => {
    const res = splitLeadingUserQuotes('> first quote\n> line 2\n\n> second quote\n\nmy message');
    expect(res).toEqual({
      quotes: ['first quote\nline 2', 'second quote'],
      body: 'my message',
    });
  });

  it('splits single-newline quote prefills (e.g. from composer quote insertion)', () => {
    const res = splitLeadingUserQuotes('> quoted line 1\n> quoted line 2\nreply immediately');
    expect(res).toEqual({
      quotes: ['quoted line 1\nquoted line 2'],
      body: 'reply immediately',
    });
  });

  it('preserves nested quote markers cleanly', () => {
    const res = splitLeadingUserQuotes('>> nested inner\n> outer line\n\nfollow-up');
    expect(res).toEqual({
      quotes: ['> nested inner\nouter line'],
      body: 'follow-up',
    });
    expect(extractQuoteSummaryLine(res.quotes)).toBe('nested inner');
  });

  it('handles leading #N:(path) image attachment tags before quoted text', () => {
    const res = splitLeadingUserQuotes(
      '#1:(/Users/dev/img(1).png) #2:(/Users/dev/two.jpg) > quoted context\n\nlook at these images',
    );
    expect(res).toEqual({
      quotes: ['quoted context'],
      body: '#1:(/Users/dev/img(1).png) #2:(/Users/dev/two.jpg) look at these images',
    });
  });

  it('leaves quote-only messages unsplit so the bubble is never empty', () => {
    const quoteOnly = '> only quoted content\n> line two';
    expect(splitLeadingUserQuotes(quoteOnly)).toEqual({
      quotes: [],
      body: quoteOnly,
    });

    const quoteWithTrailingBlank = '> only quoted\n\n   ';
    expect(splitLeadingUserQuotes(quoteWithTrailingBlank)).toEqual({
      quotes: [],
      body: quoteWithTrailingBlank,
    });
  });

  it('leaves mid-message `>` untouched', () => {
    const midQuote = 'actual text first\n> inline quote later';
    expect(splitLeadingUserQuotes(midQuote)).toEqual({
      quotes: [],
      body: midQuote,
    });

    const comparison = 'a > b is true';
    expect(splitLeadingUserQuotes(comparison)).toEqual({
      quotes: [],
      body: comparison,
    });
  });

  it('ignores empty bare `>` prefix lines when there is no quoted content', () => {
    const emptyQuote = '>\n\nactual text';
    expect(splitLeadingUserQuotes(emptyQuote)).toEqual({
      quotes: [],
      body: emptyQuote,
    });
  });

  it('normalizes CRLF line endings cleanly when splitting', () => {
    const res = splitLeadingUserQuotes('> line 1\r\n> line 2\r\n\r\nreply line');
    expect(res).toEqual({
      quotes: ['line 1\nline 2'],
      body: 'reply line',
    });
  });

  it('keeps mid-reply `>` lines inside the user body after leading quote', () => {
    const res = splitLeadingUserQuotes('> leading quote\n\nmy reply\n\n> inline comparison');
    expect(res).toEqual({
      quotes: ['leading quote'],
      body: 'my reply\n\n> inline comparison',
    });
  });
});

describe('extractQuoteSummaryLine', () => {
  it('picks the first non-empty line across blocks and collapses whitespace', () => {
    expect(extractQuoteSummaryLine(['\n  \n>   nested   summary  line\nsecond line'])).toBe('nested summary line');
    expect(extractQuoteSummaryLine(['', 'first non-empty\nnext'])).toBe('first non-empty');
    expect(extractQuoteSummaryLine(['   \n\t'])).toBe('');
  });
});
