#ifndef IMCODES_AIDESK_PANEL_HOST_WINDOWS_PANEL_HOST_LIFECYCLE_H_
#define IMCODES_AIDESK_PANEL_HOST_WINDOWS_PANEL_HOST_LIFECYCLE_H_

namespace imcodes::aidesk_panel_host {

struct WebViewLifecycleState {
  bool tray_mode = false;
  bool tray_added = false;
  bool webview_started = false;
  bool webview_ever_ready = false;
  bool force_close = false;
  int exit_code = 0;
};

enum class FailureReaction {
  kNone,
  kDestroyWithErrorExit,
  kHideToTrayForRetry,
};

inline bool TryBeginWebViewInit(WebViewLifecycleState& state, bool has_window) {
  if (state.webview_started || !has_window) return false;
  state.webview_started = true;
  return true;
}

inline FailureReaction HandleWebViewInitFailureState(WebViewLifecycleState& state, bool has_window) {
  state.webview_started = false;
  if (!has_window) return FailureReaction::kNone;
  if (!state.tray_added || (!state.tray_mode && !state.webview_ever_ready)) {
    state.force_close = true;
    state.exit_code = 1;
    return FailureReaction::kDestroyWithErrorExit;
  }
  return FailureReaction::kHideToTrayForRetry;
}

inline void MarkWebViewReady(WebViewLifecycleState& state) {
  state.webview_ever_ready = true;
}

inline bool ShouldHideWindowOnClose(const WebViewLifecycleState& state) {
  return state.tray_added && !state.force_close;
}

}  // namespace imcodes::aidesk_panel_host

#endif  // IMCODES_AIDESK_PANEL_HOST_WINDOWS_PANEL_HOST_LIFECYCLE_H_
