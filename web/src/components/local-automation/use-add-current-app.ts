import { useEffect, useRef, useState } from 'preact/hooks';
import {
  appendForegroundAppToFilterText,
  type LocalAutomationPhoneKeywordRule,
} from '@shared/local-automation.js';
import type { PcAppLocalAutomationBridge } from '../../native-platform.js';
import type { RuleAppFilterFeedback, RuleAppFilterTarget } from './RuleAppFilterFields.js';

export interface UseAddCurrentForegroundAppOptions {
  bridge: PcAppLocalAutomationBridge | null;
  editingRule: LocalAutomationPhoneKeywordRule | null;
  allowedAppsText: string;
  blockedAppsText: string;
  setAllowedAppsText: (next: string) => void;
  setBlockedAppsText: (next: string) => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}

export function useAddCurrentForegroundApp({
  bridge,
  editingRule,
  allowedAppsText,
  blockedAppsText,
  setAllowedAppsText,
  setBlockedAppsText,
  t,
}: UseAddCurrentForegroundAppOptions) {
  const mountedRef = useRef(true);
  const allowedAppsTextRef = useRef(allowedAppsText);
  allowedAppsTextRef.current = allowedAppsText;
  const blockedAppsTextRef = useRef(blockedAppsText);
  blockedAppsTextRef.current = blockedAppsText;
  const [addingCurrentAppTarget, setAddingCurrentAppTarget] = useState<RuleAppFilterTarget | null>(null);
  const [addCurrentAppFeedback, setAddCurrentAppFeedback] = useState<RuleAppFilterFeedback | null>(null);
  const reqIdRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const resetAddCurrentApp = () => {
    reqIdRef.current += 1;
    setAddingCurrentAppTarget(null);
    setAddCurrentAppFeedback(null);
  };

  useEffect(() => {
    resetAddCurrentApp();
  }, [editingRule?.id, editingRule?.deviceId]);

  const handleAddCurrentApp = async (target: RuleAppFilterTarget) => {
    if (addingCurrentAppTarget !== null || !bridge?.getPhoneForegroundApp) return;
    const deviceId = editingRule?.deviceId?.trim() ?? '';
    if (!deviceId) {
      setAddCurrentAppFeedback({
        target,
        kind: 'err',
        text: t('local_automation.add_current_app_no_device'),
      });
      return;
    }
    const reqId = (reqIdRef.current += 1);
    setAddingCurrentAppTarget(target);
    setAddCurrentAppFeedback(null);
    try {
      const res = await bridge.getPhoneForegroundApp(deviceId);
      if (!mountedRef.current || reqIdRef.current !== reqId) return;
      if (!res.ok || !res.foregroundApp) {
        setAddCurrentAppFeedback({
          target,
          kind: 'err',
          text: res.ok === false && res.error && res.error !== 'foreground_app_unavailable'
            ? t('local_automation.add_current_app_error_detail', { error: res.error })
            : t('local_automation.add_current_app_unavailable'),
        });
        return;
      }
      const fg = res.foregroundApp;
      const candidates = [fg.bundleId, fg.name]
        .map((v) => (v ?? '').trim())
        .filter((v, idx, arr) => v.length > 0 && arr.findIndex((o) => o.toLowerCase() === v.toLowerCase()) === idx);
      if (candidates.length === 0) {
        setAddCurrentAppFeedback({
          target,
          kind: 'err',
          text: t('local_automation.add_current_app_unavailable'),
        });
        return;
      }
      const currentText = target === 'allowed' ? allowedAppsTextRef.current : blockedAppsTextRef.current;
      const merged = appendForegroundAppToFilterText(currentText, fg);
      if (merged.added) {
        if (target === 'allowed') setAllowedAppsText(merged.nextText);
        else setBlockedAppsText(merged.nextText);
        setAddCurrentAppFeedback({
          target,
          kind: 'ok',
          text: t('local_automation.add_current_app_added', { app: merged.addedEntries.join(', ') }),
        });
      } else {
        setAddCurrentAppFeedback({
          target,
          kind: 'info',
          text: t('local_automation.add_current_app_duplicate', { app: candidates.join(', ') }),
        });
      }
    } catch (error) {
      if (!mountedRef.current || reqIdRef.current !== reqId) return;
      const detail = error instanceof Error ? error.message : '';
      setAddCurrentAppFeedback({
        target,
        kind: 'err',
        text: detail
          ? t('local_automation.add_current_app_error_detail', { error: detail })
          : t('local_automation.add_current_app_unavailable'),
      });
    } finally {
      if (mountedRef.current && reqIdRef.current === reqId) {
        setAddingCurrentAppTarget(null);
      }
    }
  };

  return {
    addingCurrentAppTarget,
    addCurrentAppFeedback,
    resetAddCurrentApp,
    handleAddCurrentApp,
  };
}
