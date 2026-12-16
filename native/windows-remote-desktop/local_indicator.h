#ifndef IMCODES_REMOTE_DESKTOP_LOCAL_INDICATOR_H_
#define IMCODES_REMOTE_DESKTOP_LOCAL_INDICATOR_H_

#include <windows.h>

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <functional>
#include <mutex>
#include <optional>
#include <string>
#include <thread>

#include "third_party/imcodes_remote_desktop/common/local_indicator_i18n.h"
#include "third_party/imcodes_remote_desktop/common/local_indicator_visuals.h"
#include "third_party/imcodes_remote_desktop/worker_policy.h"

namespace imcodes::rd {

// A native disclosure shown on the interactive desktop for the full lifetime
// of every remote-desktop session. It can collapse to a persistent corner
// affordance, but never disappears while a viewer is connected. Input is also
// dispatched on this window's interactive-desktop thread so SendInput cannot
// silently target a non-interactive service/thread desktop.
class LocalIndicator {
 public:
  using StopAll = std::function<void()>;
  using EnvironmentChanged = std::function<void(uint32_t)>;

  LocalIndicator();
  ~LocalIndicator();
  LocalIndicator(const LocalIndicator&) = delete;
  LocalIndicator& operator=(const LocalIndicator&) = delete;

  bool Start(StopAll stop_all, EnvironmentChanged environment_changed);
  /**
   * Name of the desktop this indicator's window and input thread are bound to.
   * Empty until Start() succeeds. The worker compares it against the desktop
   * that currently receives input to decide when to move.
   */
  std::wstring BoundDesktop() const;
  /**
   * Counts only, and deliberately so. Nothing a remote requester supplies --
   * display name, session label, message, hostname -- may reach this window:
   * it is an always-on-top, unclosable disclosure, so any attacker-controlled
   * string rendered here becomes a spoofing surface for the disclosure itself.
   * The signature is the enforcement point; keep it free of string parameters.
   */
  void Update(int viewers, int controllers);
  void UpdateAccessPaused(bool paused);
  UINT DispatchInput(UINT count, LPINPUT inputs, int size);
  bool MovePointer(int x, int y);
  void NotifyInputActivity();
  bool InputAvailable();
  DWORD ClipboardSequence() const;
  std::optional<std::u16string> ReadClipboardText(
      DWORD previous_sequence);
  void Stop();
  void SetPlacementPathForTest(std::wstring path);
  static imcodes::remote_desktop::common::LocalIndicatorPersistedState
  LoadPlacementState(const std::wstring& override_path = {});
  static void SavePlacementState(
      const imcodes::remote_desktop::common::LocalIndicatorPersistedState&
          state,
      const std::wstring& override_path = {});

 private:
  static LRESULT CALLBACK WindowProc(HWND window, UINT message,
                                     WPARAM wparam, LPARAM lparam);
  LRESULT HandleMessage(HWND window, UINT message,
                        WPARAM wparam, LPARAM lparam);
  void ThreadMain();
  void RefreshWindow();
  void PaintWindow(HWND window);
  void AnchorToCorner(HWND window);
  void UpdateDragPosition(HWND window, int screen_x, int screen_y);
  void SetCollapsed(bool collapsed, bool persist);
  void SetTucked(bool tucked);
  void PersistPlacement();
  void NotifyInputActivityOnUiThread(HWND window);
  int DesiredCollapsedWidth() const;
  void RequestStopAll();

  StopAll stop_all_;
  EnvironmentChanged environment_changed_;
  std::thread thread_;
  std::mutex start_mutex_;
  std::condition_variable start_cv_;
  std::atomic<HWND> window_{nullptr};
  mutable std::mutex bound_desktop_mutex_;
  std::wstring bound_desktop_;
  mutable std::mutex placement_mutex_;
  std::wstring placement_path_override_;
  bool start_complete_ = false;
  bool start_ok_ = false;
  bool collapsed_ = true;
  bool tucked_ = false;
  imcodes::remote_desktop::common::LocalIndicatorGestureTracker gesture_{};
  imcodes::remote_desktop::common::LocalIndicatorAnchorState anchor_{};
  int presented_collapsed_width_ = 54;
  int presented_viewers_ = 0;
  int presented_controllers_ = 0;
  bool activity_timer_running_ = false;
  bool wts_registered_ = false;
  std::atomic<int> viewers_{0};
  std::atomic<int> controllers_{0};
  imcodes::remote_desktop::common::LocalIndicatorActivityState activity_state_{};
  std::atomic<bool> access_paused_{false};
  std::atomic<bool> stopping_{false};
  std::atomic<bool> confirming_stop_{false};
  std::atomic<bool> stop_requested_{false};
  std::atomic<imcodes::remote_desktop::common::LocalIndicatorLocale> locale_{
      imcodes::remote_desktop::common::LocalIndicatorLocale::kEn};
};

}  // namespace imcodes::rd

#endif  // IMCODES_REMOTE_DESKTOP_LOCAL_INDICATOR_H_
