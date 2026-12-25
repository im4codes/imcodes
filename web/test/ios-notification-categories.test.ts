import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const appDelegatePath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../ios/App/App/AppDelegate.swift',
);
const appDelegate = readFileSync(appDelegatePath, 'utf8').replace(/\r\n/g, '\n');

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
      '完整問題',
      '完整问题',
      '全文',
      '전체 질문',
      'Pregunta completa',
      'Полный вопрос',
      'Full Question',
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

  it('handles ask.answer.resolved silent background push with account isolation, origin/type checks, conflict-rejecting matching, bounded hash fallback, and neutral notification name', () => {
    expect(appDelegate).toContain('static let askAnswerResolvedNotificationName = Notification.Name("imcodes.askAnswerResolved")');
    expect(appDelegate).toContain('static let askAnswerResolvedPushType = "ask.answer.resolved"');
    expect(appDelegate).toContain('static let askQuestionPushType = "ask.question"');
    expect(appDelegate).toContain('static let questionEventIdField = "questionEventId"');
    expect(appDelegate).toContain('static let questionEventIdHashField = "questionEventIdHash"');
    expect(appDelegate).toContain('static let askQuestionEventIdMaxBytes = 512');

    const matcherFn = extractBlock(appDelegate, 'static func matchesDeliveredAskNotification(');
    expect(matcherFn).toContain('guard (deliveredUserInfo["type"] as? String) == Self.askQuestionPushType else');
    expect(matcherFn).toContain('deliveredServerId == serverId, deliveredSession == session');
    expect(matcherFn).toContain('deliveredUserId != expectedUserId');
    expect(matcherFn).toContain('NotificationReplyAuthStore.normalizeServerUrl(rawDeliveredOrigin)');
    expect(matcherFn).toContain('deliveredOrigin == expectedOrigin');
    expect(matcherFn).toContain('if !toolUseId.isEmpty && !deliveredToolUseId.isEmpty && deliveredToolUseId != toolUseId');
    expect(matcherFn).toContain('if !eventId.isEmpty && !deliveredQuestionEventId.isEmpty && deliveredQuestionEventId != eventId');
    expect(matcherFn).toContain('if !eventIdHash.isEmpty && !deliveredQuestionEventIdHash.isEmpty && deliveredQuestionEventIdHash != eventIdHash');
    expect(matcherFn).toContain('eventId.utf8.count <= Self.askQuestionEventIdMaxBytes');
    expect(matcherFn).toContain('else if matchesTool');
    expect(matcherFn).toContain('return matchesTool || matchesEvent');

    const handlerFn = extractBlock(appDelegate, 'didReceiveRemoteNotification userInfo: [AnyHashable: Any]');
    expect(handlerFn).toContain('userInfo["type"] as? String) == Self.askAnswerResolvedPushType');
    expect(handlerFn).toContain('if !rawOrigin.isEmpty && payloadOrigin == nil');
    expect(handlerFn).toContain('NotificationReplyAuthStore.load()');
    expect(handlerFn).toContain('payloadUserId != creds.userId');
    expect(handlerFn).toContain('payloadOrigin != creds.serverUrl');
    expect(handlerFn).toContain('expectedOrigin: effectiveExpectedOrigin');
    expect(handlerFn).toContain('eventIdHash: eventIdHash');
    expect(handlerFn).toContain('center.removeDeliveredNotifications(withIdentifiers: matchingIds)');
    expect(handlerFn).toContain('NotificationCenter.default.post(');
    expect(handlerFn).toContain('Self.askAnswerResolvedNotificationName');
    expect(handlerFn).toContain('completionHandler(.newData)');
    expect(handlerFn).toContain('completionHandler(.noData)');
    // Ensure zero extension-kit symbol coupling inside the neutral silent push handler.
    expect(handlerFn).not.toContain('ProLiveActivity');
    expect(handlerFn).not.toContain('canImport');
  });
});
