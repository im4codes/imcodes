export async function resetWebSharedCachesForTests(): Promise<void> {
  try {
    const { __resetPrefCacheForTests } = await import('../src/hooks/usePref.js');
    __resetPrefCacheForTests();
  } catch { /* tests may mock dependencies during module loading */ }
  try {
    const { __resetSharedResourcesForTests } = await import('../src/stores/shared-resource.js');
    __resetSharedResourcesForTests();
  } catch { /* optional */ }
  try {
    const quickDataModule = await import('../src/components/QuickInputPanel.js');
    if (typeof quickDataModule.__resetQuickDataForTests === 'function') {
      quickDataModule.__resetQuickDataForTests();
    }
  } catch { /* optional; some suites mock QuickInputPanel or api.ts narrowly */ }
  try {
    const { __resetMessagePinsCacheForTests } = await import('../src/hooks/useMessagePins.js');
    __resetMessagePinsCacheForTests();
  } catch { /* optional; some suites mock the pin hook */ }
  try {
    const { __resetMessagePinNavigationForTests } = await import('../src/message-pin-navigation.js');
    __resetMessagePinNavigationForTests();
  } catch { /* optional */ }
  try {
    const { resetHoverPreviewGateForTests } = await import('../src/hover-preview-gate.js');
    resetHoverPreviewGateForTests();
  } catch { /* optional */ }
  try {
    const { __resetDaemonCapabilityCacheForTests } = await import('../src/daemon-capability-cache.js');
    __resetDaemonCapabilityCacheForTests();
  } catch { /* optional */ }
  try {
    const { resetHistoryPushRetryTimersForTests } = await import('../src/push-account-switch.js');
    resetHistoryPushRetryTimersForTests();
  } catch { /* optional; some suites mock push-account-switch dependencies narrowly */ }
}
