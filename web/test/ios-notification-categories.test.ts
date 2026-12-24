import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const appDelegatePath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../ios/App/App/AppDelegate.swift',
);
const appDelegate = readFileSync(appDelegatePath, 'utf8');

function extractBlock(source: string, anchor: string): string {
  const start = source.indexOf(anchor);
  if (start === -1) throw new Error(`Anchor not found: ${anchor}`);
  const braceOpen = source.indexOf('{', start);
  if (braceOpen === -1) throw new Error(`Opening brace not found for: ${anchor}`);
  let depth = 0;
  for (let i = braceOpen; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Closing brace not found for: ${anchor}`);
}

describe('iOS ask-question interactive notification categories', () => {
  it('declares IMCODES_VIEW_QUESTION and preserves existing category/action anchors', () => {
    expect(appDelegate).toContain('Self.registerInteractiveNotificationCategories()');
    expect(appDelegate).toContain('static let askQuestionCategoryId = "IMCODES_ASK_QUESTION"');
    expect(appDelegate).toContain('static let askQuestionReplyOnlyCategoryId = "IMCODES_ASK_QUESTION_REPLY"');
    expect(appDelegate).toContain('static let approveRecommendedActionId = "IMCODES_APPROVE_RECOMMENDED"');
    expect(appDelegate).toContain('static let viewQuestionActionId = "IMCODES_VIEW_QUESTION"');
    expect(appDelegate).toContain('static let voiceReplyActionId = "IMCODES_VOICE_REPLY"');
    expect(appDelegate).toContain('static let directReplyActionId = "IMCODES_DIRECT_REPLY"');
  });

  it('registers viewQuestionAction with [.foreground] in the exact slot and stays within the iOS 4-action limit', () => {
    const fn = extractBlock(appDelegate, 'static func registerInteractiveNotificationCategories()');
    expect(fn).toMatch(
      /let\s+viewQuestionAction\s*=\s*UNNotificationAction\(\s*identifier:\s*viewQuestionActionId,\s*title:\s*strings\.viewQuestion,\s*options:\s*\[\.foreground\]\s*\)/,
    );

    const askMatch = fn.match(
      /let\s+askCategory\s*=\s*UNNotificationCategory\(\s*identifier:\s*askQuestionCategoryId,\s*actions:\s*\[([^\]]+)\]/,
    );
    expect(askMatch).not.toBeNull();
    const askActions = askMatch![1].split(',').map((s) => s.trim());
    expect(askActions).toEqual([
      'approveAction',
      'viewQuestionAction',
      'voiceReplyAction',
      'replyAction',
    ]);
    expect(askActions.length).toBeLessThanOrEqual(4);

    const replyOnlyMatch = fn.match(
      /let\s+askReplyOnlyCategory\s*=\s*UNNotificationCategory\(\s*identifier:\s*askQuestionReplyOnlyCategoryId,\s*actions:\s*\[([^\]]+)\]/,
    );
    expect(replyOnlyMatch).not.toBeNull();
    const replyOnlyActions = replyOnlyMatch![1].split(',').map((s) => s.trim());
    expect(replyOnlyActions).toEqual([
      'viewQuestionAction',
      'voiceReplyAction',
      'replyAction',
    ]);
    expect(replyOnlyActions.length).toBeLessThanOrEqual(4);
  });

  it('provides localized viewQuestion titles for all 7 supported languages', () => {
    const fn = extractBlock(appDelegate, 'private static func localizedNotificationActionStrings()');
    expect(fn).toContain('viewQuestion: String');
    for (const label of [
      '檢視完整問題',
      '查看完整问题',
      '全文を見る',
      '전체 질문 보기',
      'Ver pregunta completa',
      'Показать полностью',
      'View Full Question',
    ]) {
      expect(fn).toContain(`"${label}"`);
    }
    for (const prefix of ['"zh-hant"', '"zh"', '"ja"', '"ko"', '"es"', '"ru"']) {
      expect(fn).toContain(`lang.hasPrefix(${prefix})`);
    }
  });

  it('routes IMCODES_VIEW_QUESTION to foreground app open instead of background ask-answer submission', () => {
    const fn = extractBlock(appDelegate, 'func userNotificationCenter(_ center: UNUserNotificationCenter,\n                                didReceive response: UNNotificationResponse,');
    const viewBranch = extractBlock(fn, 'if response.actionIdentifier == Self.viewQuestionActionId');
    expect(viewBranch).toContain('self.registerLocalPluginsIfNeeded()');
    expect(viewBranch).toContain('ShareReceiverPlugin.shared.drainInboxFilesIfNeeded()');
    expect(viewBranch).toContain('ShareReceiverPlugin.shared.flushToWebView()');
    expect(viewBranch).toContain('self.forwardCapacitorDidReceive(response)');
    expect(viewBranch).toContain('completionHandler()');
    expect(viewBranch).toContain('return');
    expect(viewBranch).not.toContain('handleInteractiveAskQuestionResponse');
    expect(viewBranch).not.toContain('submitInteractiveAskAnswer');
  });
});
