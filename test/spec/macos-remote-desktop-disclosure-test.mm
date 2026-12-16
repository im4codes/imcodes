#include "macos_local_disclosure.h"
#include "local_indicator_visuals.h"

#ifdef __APPLE__
#import <AppKit/AppKit.h>
#endif

#include <sysexits.h>
#include <unistd.h>

#include <climits>
#include <cmath>
#include <cstdlib>
#include <iostream>
#include <memory>
#include <string>
#include <utility>
#include <vector>

namespace common = imcodes::remote_desktop::common;
namespace macos = imcodes::remote_desktop::macos;

namespace {

void Require(bool condition, const char *message) {
  if (!condition) {
    std::cerr << "FAIL: " << message << '\n';
    std::exit(1);
  }
}

class FakeDisclosureBackend final : public macos::MacosLocalDisclosureBackend {
public:
  common::ReadinessState ProbeReadiness() noexcept override {
    call_order.emplace_back("probe");
    common::ReadinessState next_readiness = readiness;
    if (ready_probe_budget == 0) {
      next_readiness = common::ReadinessState::kUnavailable;
    } else if (ready_probe_budget > 0) {
      --ready_probe_budget;
    }
    return visible && next_readiness == common::ReadinessState::kReady
               ? common::ReadinessState::kReady
               : common::ReadinessState::kUnavailable;
  }

  bool Show(std::uint32_t next_viewers, std::uint32_t next_controllers,
            std::uint64_t next_generation,
            macos::MacosDisclosureEventSink next_event_sink) noexcept override {
    call_order.emplace_back("show");
    ++show_count;
    viewers = next_viewers;
    controllers = next_controllers;
    generation = next_generation;
    event_sink = std::move(next_event_sink);
    visible = show_succeeds;
    if (event_during_show && event_sink) {
      visible = false;
      event_sink(macos::MacosDisclosureEvent::kWindowFailed, generation);
    }
    return show_succeeds;
  }

  void Hide() noexcept override {
    call_order.emplace_back("hide");
    ++hide_count;
    visible = false;
  }

  void NotifyInputActivity() noexcept override {
    ++activity_count;
  }

  void SetAccessPaused(bool paused) noexcept override {
    access_paused = paused;
  }

  void Fire(macos::MacosDisclosureEvent event, std::uint64_t event_generation) {
    visible = false;
    if (event_sink) {
      event_sink(event, event_generation);
    }
  }

  common::ReadinessState readiness = common::ReadinessState::kReady;
  // Negative means every probe uses `readiness`; zero forces unavailable.
  // A positive value allows exactly that many ready probes before loss.
  int ready_probe_budget = -1;
  std::vector<std::string> call_order;
  macos::MacosDisclosureEventSink event_sink;
  bool show_succeeds = true;
  bool event_during_show = false;
  bool visible = false;
  std::uint32_t viewers = 0;
  std::uint32_t controllers = 0;
  std::uint64_t generation = 0;
  int show_count = 0;
  int hide_count = 0;
  int activity_count = 0;
  bool access_paused = false;
};

} // namespace

int main() {
  {
    auto process_backend = std::make_unique<FakeDisclosureBackend>();
    FakeDisclosureBackend* process_backend_ptr = process_backend.get();
    macos::MacosLocalDisclosureAdapter process_adapter(
        std::move(process_backend), [](std::uint64_t) {});
    int ready_count = 0;
    int failed_count = 0;
    int probe_count = 0;
    int loop_count = 0;
    std::uint64_t expected_generation = 7;
    auto run_process = [&](macos::DisclosureStartupOutcome outcome,
                           bool probe_only = false) {
      ready_count = 0;
      failed_count = 0;
      probe_count = 0;
      loop_count = 0;
      return macos::RunDisclosureProcessAfterStartup(
          outcome, expected_generation, probe_only, process_adapter,
          macos::DisclosureProcessCallbacks{
              .emit_ready = [&](std::uint64_t generation) {
                Require(generation == expected_generation,
                        "Ready preserves the exact generation");
                ++ready_count;
                return true;
              },
              .emit_failed = [&](std::uint64_t generation) {
                Require(generation == expected_generation,
                        "Failed preserves the exact generation");
                ++failed_count;
              },
              .report_probe_success = [&] { ++probe_count; },
              .run_visible_loop = [&] {
                ++loop_count;
                return 73;
              },
          });
    };

    for (const macos::DisclosureStartupOutcome failure : {
             macos::DisclosureStartupOutcome::kBeginSessionFailed,
             macos::DisclosureStartupOutcome::kShowFailed,
             macos::DisclosureStartupOutcome::kNotVisible,
             macos::DisclosureStartupOutcome::kReadinessLost,
         }) {
      for (const bool probe_only : {false, true}) {
        Require(run_process(failure, probe_only) == EX_UNAVAILABLE,
                "every failed startup returns unavailable, including probes");
        Require(failed_count == 1 && ready_count == 0 && loop_count == 0 &&
                    probe_count == 0,
                "failed startup emits Failed before probe, Ready, or run");
      }
    }

    Require(process_adapter.BeginSession(expected_generation) &&
                process_adapter.Show(1, 0),
            "normal process fixture starts from a visible disclosure");
    const int hide_count_before_loop = process_backend_ptr->hide_count;
    Require(run_process(macos::DisclosureStartupOutcome::kVisibleAndReady) ==
                73,
            "visible-and-ready startup enters the production loop");
    Require(ready_count == 1 && failed_count == 0 && loop_count == 1 &&
                probe_count == 0 &&
                process_backend_ptr->hide_count == hide_count_before_loop + 1,
            "visible startup emits Ready, runs, and performs final cleanup");

    expected_generation = 8;
    Require(process_adapter.BeginSession(expected_generation) &&
                process_adapter.Show(1, 0),
            "probe-only fixture starts from a visible disclosure");
    const int hide_count_before_probe = process_backend_ptr->hide_count;
    Require(run_process(macos::DisclosureStartupOutcome::kVisibleAndReady,
                        true) == EX_OK,
            "probe-only visible startup exits successfully");
    Require(ready_count == 0 && failed_count == 0 && loop_count == 0 &&
                probe_count == 1 &&
                process_backend_ptr->hide_count == hide_count_before_probe + 1,
            "probe-only reports success without Ready and performs bounded cleanup");
  }

  {
    std::vector<std::uint64_t> startup_stops;
    auto startup_backend = std::make_unique<FakeDisclosureBackend>();
    FakeDisclosureBackend* startup_backend_ptr = startup_backend.get();
    macos::MacosLocalDisclosureAdapter startup(
        std::move(startup_backend),
        [&startup_stops](std::uint64_t generation) {
          startup_stops.push_back(generation);
        });
    Require(macos::RunDisclosureStartup(startup, 10, 2, 1) ==
                macos::DisclosureStartupOutcome::kVisibleAndReady,
            "production startup shows before confirming readiness");
    Require(startup_backend_ptr->call_order ==
                std::vector<std::string>{"show", "probe", "probe"},
            "no readiness probe may run before the disclosure is shown");
    Require(startup.IsVisible() && startup_stops.empty(),
            "successful startup leaves one visible disclosure without Stop");
    startup.Hide();
    Require(startup_backend_ptr->call_order ==
                std::vector<std::string>{"show", "probe", "probe", "hide"},
            "probe-only cleanup can hide the confirmed surface exactly once");
  }

  {
    auto missing_stop_backend = std::make_unique<FakeDisclosureBackend>();
    FakeDisclosureBackend* missing_stop_ptr = missing_stop_backend.get();
    macos::MacosLocalDisclosureAdapter missing_stop(
        std::move(missing_stop_backend), {});
    Require(macos::RunDisclosureStartup(missing_stop, 11, 1, 0) ==
                macos::DisclosureStartupOutcome::kBeginSessionFailed,
            "startup reports a missing trusted Stop boundary");
    Require(missing_stop_ptr->call_order.empty(),
            "BeginSession failure cannot touch the disclosure backend");
  }

  {
    std::vector<std::uint64_t> show_failure_stops;
    auto show_failure_backend = std::make_unique<FakeDisclosureBackend>();
    FakeDisclosureBackend* show_failure_ptr = show_failure_backend.get();
    show_failure_ptr->show_succeeds = false;
    macos::MacosLocalDisclosureAdapter show_failure(
        std::move(show_failure_backend),
        [&show_failure_stops](std::uint64_t generation) {
          show_failure_stops.push_back(generation);
        });
    Require(macos::RunDisclosureStartup(show_failure, 12, 1, 0) ==
                macos::DisclosureStartupOutcome::kShowFailed,
            "startup reports backend window creation failure");
    Require(show_failure_ptr->call_order ==
                std::vector<std::string>{"show", "hide"},
            "failed Show tears down without probing an absent surface");
    Require(show_failure_stops == std::vector<std::uint64_t>{12} &&
                !show_failure.IsVisible(),
            "failed Show revokes the exact generation and leaves no surface");
  }

  {
    std::vector<std::uint64_t> readiness_loss_stops;
    auto readiness_loss_backend = std::make_unique<FakeDisclosureBackend>();
    FakeDisclosureBackend* readiness_loss_ptr = readiness_loss_backend.get();
    readiness_loss_ptr->ready_probe_budget = 1;
    macos::MacosLocalDisclosureAdapter readiness_loss(
        std::move(readiness_loss_backend),
        [&readiness_loss_stops](std::uint64_t generation) {
          readiness_loss_stops.push_back(generation);
        });
    Require(macos::RunDisclosureStartup(readiness_loss, 13, 1, 0) ==
                macos::DisclosureStartupOutcome::kReadinessLost,
            "startup distinguishes readiness loss after visible Show");
    Require(readiness_loss_ptr->call_order ==
                std::vector<std::string>{"show", "probe", "probe", "hide"},
            "post-Show readiness loss performs one fail-closed cleanup");
    Require(readiness_loss_stops == std::vector<std::uint64_t>{13} &&
                !readiness_loss.IsVisible(),
            "readiness loss revokes the exact generation and hides the window");
  }

  {
    auto no_stop_backend = std::make_unique<FakeDisclosureBackend>();
    macos::MacosLocalDisclosureAdapter no_stop(std::move(no_stop_backend), {});
    Require(!no_stop.BeginSession(1),
            "readiness cannot start without a trusted local Stop boundary");
  }

  std::vector<std::uint64_t> stopped_generations;
  auto backend = std::make_unique<FakeDisclosureBackend>();
  FakeDisclosureBackend *backend_ptr = backend.get();
  macos::MacosLocalDisclosureAdapter disclosure(
      std::move(backend), [&stopped_generations](std::uint64_t generation) {
        stopped_generations.push_back(generation);
      });

  Require(disclosure.ProbeReadiness() == common::ReadinessState::kUnavailable,
          "disclosure is unavailable before an active generation");
  Require(disclosure.BeginSession(41), "first generation starts");
  Require(disclosure.ProbeReadiness() == common::ReadinessState::kUnavailable,
          "route readiness remains unavailable before the window is visible");
  Require(disclosure.Show(0, 0),
          "a pending route keeps the safety disclosure visible without inventing a viewer");
  Require(backend_ptr->viewers == 0 && backend_ptr->controllers == 0,
          "pending disclosure reports truthful zero counts");
  Require(disclosure.Show(2, 1), "bounded local disclosure becomes visible");
  Require(disclosure.IsVisible() && backend_ptr->visible,
          "successful Show owns a visible disclosure");
  Require(backend_ptr->viewers == 2 && backend_ptr->controllers == 1,
          "backend receives only viewer/controller counts");
  Require(disclosure.ProbeReadiness() == common::ReadinessState::kReady,
          "readiness becomes ready only after visibility confirmation");
  const int activity_before = backend_ptr->activity_count;
  disclosure.NotifyInputActivity();
  Require(backend_ptr->activity_count == activity_before + 1,
          "input activity reaches the visible disclosure backend");

  backend_ptr->Fire(macos::MacosDisclosureEvent::kLocalStop, 41);
  Require(stopped_generations == std::vector<std::uint64_t>{41},
          "trusted local Stop ends all routes for the live generation");
  Require(disclosure.ProbeReadiness() == common::ReadinessState::kUnavailable,
          "local Stop synchronously revokes disclosure readiness");
  backend_ptr->Fire(macos::MacosDisclosureEvent::kWindowClosed, 41);
  Require(stopped_generations.size() == 1,
          "duplicate local events cannot dispatch Stop twice");
  const int hide_count_before_duplicate_cleanup = backend_ptr->hide_count;
  disclosure.Hide();
  disclosure.Hide();
  Require(backend_ptr->hide_count == hide_count_before_duplicate_cleanup,
          "duplicate Hide does not repeat backend cleanup");

  Require(disclosure.BeginSession(50), "next generation starts");
  Require(disclosure.Show(1, 0), "viewer-only disclosure is valid");
  const macos::MacosDisclosureEventSink stale_sink = backend_ptr->event_sink;
  Require(disclosure.BeginSession(51), "new generation replaces the old one");
  stale_sink(macos::MacosDisclosureEvent::kWindowClosed, 50);
  Require(stopped_generations.size() == 1,
          "a stale window callback cannot stop a newer generation");
  Require(disclosure.Show(3, 2), "new generation can become ready");
  backend_ptr->Fire(macos::MacosDisclosureEvent::kWindowClosed, 51);
  Require(stopped_generations.back() == 51 && stopped_generations.size() == 2,
          "closing the live window fails closed");

  Require(disclosure.BeginSession(60), "crash fixture starts");
  Require(disclosure.Show(1, 1), "crash fixture becomes visible");
  disclosure.ReportProcessCrash(59);
  Require(stopped_generations.size() == 2,
          "stale process crash cannot stop the live generation");
  Require(disclosure.IsVisible(),
          "stale process crash cannot hide the live disclosure");
  disclosure.ReportProcessCrash(60);
  Require(stopped_generations.back() == 60 && stopped_generations.size() == 3,
          "live disclosure process crash stops all routes");
  disclosure.ReportProcessCrash(60);
  Require(stopped_generations.size() == 3,
          "duplicate crash notification is idempotent");

  Require(disclosure.BeginSession(70), "bounds fixture starts");
  Require(!disclosure.Show(macos::kMacosDisclosureMaxViewers + 1, 0),
          "viewer count is bounded before reaching AppKit");
  Require(!disclosure.Show(1, macos::kMacosDisclosureMaxControllers + 1),
          "controller count is bounded before reaching AppKit");
  Require(!disclosure.Show(1, 2),
          "controller count cannot exceed the visible viewer count");
  Require(backend_ptr->show_count == 5,
          "invalid counts never reach the disclosure backend");
  Require(disclosure.Show(macos::kMacosDisclosureMaxViewers,
                          macos::kMacosDisclosureMaxControllers),
          "the documented participant bounds remain usable");

  backend_ptr->readiness = common::ReadinessState::kUnavailable;
  Require(disclosure.ProbeReadiness() == common::ReadinessState::kUnavailable,
          "lost window readiness is immediately unavailable");
  Require(stopped_generations.back() == 70 && stopped_generations.size() == 4,
          "lost window readiness invokes fail-closed Stop");

  backend_ptr->readiness = common::ReadinessState::kReady;
  backend_ptr->show_succeeds = false;
  Require(disclosure.BeginSession(80), "show-failure fixture starts");
  Require(!disclosure.Show(1, 0), "window creation failure rejects Show");
  Require(stopped_generations.back() == 80 && stopped_generations.size() == 5,
          "window creation failure invokes fail-closed Stop");

  backend_ptr->show_succeeds = true;
  backend_ptr->event_during_show = true;
  Require(disclosure.BeginSession(90), "in-show failure fixture starts");
  Require(!disclosure.Show(1, 0),
          "a failure callback during Show cannot transiently grant readiness");
  Require(stopped_generations.back() == 90 && stopped_generations.size() == 6,
          "in-show failure stops the exact generation once");

  backend_ptr->event_during_show = false;
  Require(disclosure.BeginSession(110) && disclosure.Show(1, 0),
          "monotonic-generation fixture becomes visible");
  disclosure.SetAccessPaused(true);
  Require(backend_ptr->access_paused && backend_ptr->viewers == 1,
          "SetAccessPaused(true) updates paused state without altering viewer count");
  disclosure.SetAccessPaused(false);
  Require(!backend_ptr->access_paused && backend_ptr->viewers == 1,
          "SetAccessPaused(false) clears paused state");
  const int hide_count_before_stale_begin = backend_ptr->hide_count;
  Require(!disclosure.BeginSession(109),
          "stale BeginSession cannot replace the live generation");
  Require(disclosure.IsVisible() &&
              backend_ptr->hide_count == hide_count_before_stale_begin,
          "stale BeginSession cannot hide the live disclosure");
  disclosure.Hide();

  macos::MacosDisclosureEventSink callback_after_destruction;
  {
    auto dying_backend = std::make_unique<FakeDisclosureBackend>();
    FakeDisclosureBackend *dying_backend_ptr = dying_backend.get();
    macos::MacosLocalDisclosureAdapter dying(
        std::move(dying_backend),
        [&stopped_generations](std::uint64_t generation) {
          stopped_generations.push_back(generation);
        });
    Require(dying.BeginSession(100) && dying.Show(1, 0),
            "destruction fixture becomes visible");
    callback_after_destruction = dying_backend_ptr->event_sink;
  }
  callback_after_destruction(macos::MacosDisclosureEvent::kLocalStop, 100);
  Require(stopped_generations.size() == 6,
          "late AppKit callback cannot outlive the adapter");

#ifdef __APPLE__
  @autoreleasepool {
    [NSApplication sharedApplication];
    NSString *testSuite = [NSString
        stringWithFormat:@"imcodes.test.disclosure.%ld",
                         static_cast<long>(getpid())];
    NSUserDefaults *isolatedDefaults =
        [[NSUserDefaults alloc] initWithSuiteName:testSuite];
    [isolatedDefaults removePersistentDomainForName:testSuite];
    setenv("IMCODES_DISCLOSURE_DEFAULTS_SUITE", [testSuite UTF8String], 1);
    if ([[NSScreen screens] count] > 0) {
      macos::MacosLocalDisclosureAdapter live([](std::uint64_t) {});
      if (live.BeginSession(200) && live.Show(1, 0)) {
        NSWindow *panel = nil;
        for (NSWindow *win in [NSApp windows]) {
          if ([win isKindOfClass:[NSPanel class]] && win.isVisible &&
              [win.contentView respondsToSelector:@selector(tuckRect)]) {
            panel = win;
          }
        }
        Require(panel != nil, "live macOS disclosure panel is discoverable");
        const NSRect initial = panel.frame;
        Require(static_cast<int>(initial.size.width) == 76 &&
                    static_cast<int>(initial.size.height) == 38,
                "live macOS panel starts compact");

        // 1. Coalesced mouseDown -> mouseUp >= 5px without mouseDragged must drag and NOT expand.
        NSView *view = panel.contentView;
        NSEvent *downEv = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDown
                                             location:NSMakePoint(20.0, 15.0)
                                        modifierFlags:0
                                            timestamp:1.0
                                         windowNumber:panel.windowNumber
                                              context:nil
                                          eventNumber:1
                                           clickCount:1
                                             pressure:1.0];
        NSEvent *upDragEv = [NSEvent mouseEventWithType:NSEventTypeLeftMouseUp
                                               location:NSMakePoint(30.0, 15.0)
                                          modifierFlags:0
                                              timestamp:1.1
                                           windowNumber:panel.windowNumber
                                                context:nil
                                            eventNumber:2
                                             clickCount:1
                                               pressure:0.0];
        [view mouseDown:downEv];
        [view mouseUp:upDragEv];
        Require(static_cast<int>(panel.frame.size.width) == 76 &&
                    static_cast<int>(panel.frame.size.height) == 38,
                "coalesced drag >= 5px keeps compact state instead of expanding");

        // 1b. Intermediate mouseDragged followed by a distinct final release coordinate lands at release coordinate.
        const NSRect beforeMoved = panel.frame;
        NSEvent *stepDown = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDown
                                               location:NSMakePoint(20.0, 15.0)
                                          modifierFlags:0
                                              timestamp:1.2
                                           windowNumber:panel.windowNumber
                                                context:nil
                                            eventNumber:9
                                             clickCount:1
                                               pressure:1.0];
        NSEvent *stepDrag = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDragged
                                               location:NSMakePoint(10.0, 15.0)
                                          modifierFlags:0
                                              timestamp:1.3
                                           windowNumber:panel.windowNumber
                                                context:nil
                                            eventNumber:10
                                             clickCount:1
                                               pressure:1.0];
        NSEvent *stepUp = [NSEvent mouseEventWithType:NSEventTypeLeftMouseUp
                                             location:NSMakePoint(-10.0, 15.0)
                                        modifierFlags:0
                                            timestamp:1.4
                                         windowNumber:panel.windowNumber
                                              context:nil
                                          eventNumber:11
                                           clickCount:1
                                             pressure:0.0];
        [view mouseDown:stepDown];
        [view mouseDragged:stepDrag];
        Require(static_cast<int>(panel.frame.origin.x) ==
                    static_cast<int>(beforeMoved.origin.x) - 10,
                "intermediate mouseDragged moves macOS panel by -10px");
        [view mouseUp:stepUp];
        Require(static_cast<int>(panel.frame.origin.x) ==
                    static_cast<int>(beforeMoved.origin.x) - 40,
                "release applies distinct final release delta (-40px total) rather than stopping at intermediate motion");
        Require(static_cast<int>(panel.frame.size.width) == 76 &&
                    static_cast<int>(panel.frame.size.height) == 38,
                "multi-step drag with distinct release suppresses click expand");

        // 2. Click compact -> expands to 368x148, click tuckRect -> shrinks flush to edge (10x40 or 40x10).
        NSEvent *clickDown = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDown
                                                location:NSMakePoint(20.0, 15.0)
                                           modifierFlags:0
                                               timestamp:2.0
                                            windowNumber:panel.windowNumber
                                                 context:nil
                                             eventNumber:3
                                              clickCount:1
                                                pressure:1.0];
        NSEvent *clickUp = [NSEvent mouseEventWithType:NSEventTypeLeftMouseUp
                                              location:NSMakePoint(22.0, 16.0)
                                         modifierFlags:0
                                             timestamp:2.1
                                          windowNumber:panel.windowNumber
                                               context:nil
                                           eventNumber:4
                                            clickCount:1
                                              pressure:0.0];
        [view mouseDown:clickDown];
        [view mouseUp:clickUp];
        Require(static_cast<int>(panel.frame.size.width) == 368 &&
                    static_cast<int>(panel.frame.size.height) == 148,
                "sub-threshold click expands macOS panel");

        const NSPoint tuckPt = NSMakePoint(NSWidth(view.bounds) - 60.0, 20.0);
        const NSPoint appKitTuckPt = [view convertPoint:tuckPt toView:nil];
        NSEvent *tuckDown = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDown
                                               location:appKitTuckPt
                                          modifierFlags:0
                                              timestamp:3.0
                                           windowNumber:panel.windowNumber
                                                context:nil
                                            eventNumber:5
                                             clickCount:1
                                               pressure:1.0];
        NSEvent *tuckUp = [NSEvent mouseEventWithType:NSEventTypeLeftMouseUp
                                             location:appKitTuckPt
                                        modifierFlags:0
                                            timestamp:3.1
                                         windowNumber:panel.windowNumber
                                              context:nil
                                          eventNumber:6
                                           clickCount:1
                                             pressure:0.0];
        [view mouseDown:tuckDown];
        [view mouseUp:tuckUp];
        Require((static_cast<int>(panel.frame.size.width) == 10 &&
                 static_cast<int>(panel.frame.size.height) == 40) ||
                    (static_cast<int>(panel.frame.size.width) == 40 &&
                     static_cast<int>(panel.frame.size.height) == 10),
                "tuck button shrinks macOS panel to flush edge sliver");

        // 3. Screen parameter notification re-anchors without untucking.
        [[NSNotificationCenter defaultCenter]
            postNotificationName:NSApplicationDidChangeScreenParametersNotification
                          object:nil];
        Require((static_cast<int>(panel.frame.size.width) == 10 &&
                 static_cast<int>(panel.frame.size.height) == 40) ||
                    (static_cast<int>(panel.frame.size.width) == 40 &&
                     static_cast<int>(panel.frame.size.height) == 10),
                "screen parameter change preserves tucked sliver");
        NSScreen *screen = panel.screen ?: [NSScreen mainScreen];
        if (screen != nil) {
          Require(NSContainsRect(screen.visibleFrame, panel.frame),
                  "re-anchored tucked panel stays inside visibleFrame");
        }

        // 4. Cancel gesture followed by release must not untuck or expand.
        NSEvent *downBeforeCancel = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDown
                                                       location:NSMakePoint(5.0, 10.0)
                                                  modifierFlags:0
                                                      timestamp:4.0
                                                   windowNumber:panel.windowNumber
                                                        context:nil
                                                    eventNumber:7
                                                     clickCount:1
                                                       pressure:1.0];
        NSEvent *upAfterCancel = [NSEvent mouseEventWithType:NSEventTypeLeftMouseUp
                                                    location:NSMakePoint(5.0, 10.0)
                                               modifierFlags:0
                                                   timestamp:4.1
                                                windowNumber:panel.windowNumber
                                                     context:nil
                                                 eventNumber:8
                                                  clickCount:1
                                                    pressure:0.0];
        [view mouseDown:downBeforeCancel];
        [view performSelector:@selector(cancelActiveGesture)];
        [view mouseUp:upAfterCancel];
        Require((static_cast<int>(panel.frame.size.width) == 10 &&
                 static_cast<int>(panel.frame.size.height) == 40) ||
                    (static_cast<int>(panel.frame.size.width) == 40 &&
                     static_cast<int>(panel.frame.size.height) == 10),
                "cancelled gesture ignores subsequent mouseUp");

        const NSRect persistedTuckedFrame = panel.frame;
        live.Hide();

        // 5. Restarting controller restores exact persisted dragged position & tucked sliver inside visibleFrame.
        macos::MacosLocalDisclosureAdapter restarted([](std::uint64_t) {});
        Require(restarted.BeginSession(201) && restarted.Show(1, 0),
                "restarted macOS disclosure opens with persisted state");
        NSWindow *restoredPanel = nil;
        for (NSWindow *win in [NSApp windows]) {
          if ([win isKindOfClass:[NSPanel class]] && win.isVisible &&
              [win.contentView respondsToSelector:@selector(tuckRect)]) {
            restoredPanel = win;
          }
        }
        Require(restoredPanel != nil, "restored panel is visible");
        Require((static_cast<int>(restoredPanel.frame.size.width) == 10 &&
                 static_cast<int>(restoredPanel.frame.size.height) == 40) ||
                    (static_cast<int>(restoredPanel.frame.size.width) == 40 &&
                     static_cast<int>(restoredPanel.frame.size.height) == 10),
                "restarted macOS panel stays tucked across restart");
        Require(static_cast<int>(std::lround(restoredPanel.frame.origin.x)) ==
                        static_cast<int>(std::lround(persistedTuckedFrame.origin.x)) &&
                    static_cast<int>(std::lround(restoredPanel.frame.origin.y)) ==
                        static_cast<int>(std::lround(persistedTuckedFrame.origin.y)) &&
                    static_cast<int>(restoredPanel.frame.size.width) ==
                        static_cast<int>(persistedTuckedFrame.size.width) &&
                    static_cast<int>(restoredPanel.frame.size.height) ==
                        static_cast<int>(persistedTuckedFrame.size.height),
                "restarted macOS tucked panel matches exact saved origin and dimensions");
        NSScreen *restoredScreen =
            restoredPanel.screen ?: [NSScreen mainScreen];
        if (restoredScreen != nil) {
          Require(NSContainsRect(restoredScreen.visibleFrame,
                                 restoredPanel.frame),
                  "restored tucked panel stays clamped inside visibleFrame");
        }
        // Click tucked sliver -> untucks to compact 76x38 and persists untucked state.
        NSView *restoredView = restoredPanel.contentView;
        NSEvent *untuckDown = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDown
                                                 location:NSMakePoint(4.0, 4.0)
                                            modifierFlags:0
                                                timestamp:5.0
                                             windowNumber:restoredPanel.windowNumber
                                                  context:nil
                                              eventNumber:12
                                               clickCount:1
                                                 pressure:1.0];
        NSEvent *untuckUp = [NSEvent mouseEventWithType:NSEventTypeLeftMouseUp
                                               location:NSMakePoint(4.0, 4.0)
                                          modifierFlags:0
                                              timestamp:5.1
                                           windowNumber:restoredPanel.windowNumber
                                                context:nil
                                            eventNumber:13
                                             clickCount:1
                                               pressure:0.0];
        [restoredView mouseDown:untuckDown];
        [restoredView mouseUp:untuckUp];
        Require(static_cast<int>(restoredPanel.frame.size.width) == 76 &&
                    static_cast<int>(restoredPanel.frame.size.height) == 38,
                "clicking restored tucked sliver untucks to compact 76x38");
        const NSRect expectedUntuckedFrame = restoredPanel.frame;
        restarted.Hide();

        // 6. Restart after untuck restores exact compact 76x38 origin & dimensions (not tucked, not expanded).
        macos::MacosLocalDisclosureAdapter untuckedRestart([](std::uint64_t) {});
        Require(untuckedRestart.BeginSession(202) && untuckedRestart.Show(1, 0),
                "second restart opens compact panel");
        NSWindow *untuckedPanel = nil;
        for (NSWindow *win in [NSApp windows]) {
          if ([win isKindOfClass:[NSPanel class]] && win.isVisible &&
              [win.contentView respondsToSelector:@selector(tuckRect)]) {
            untuckedPanel = win;
          }
        }
        Require(untuckedPanel != nil &&
                    static_cast<int>(untuckedPanel.frame.size.width) == 76 &&
                    static_cast<int>(untuckedPanel.frame.size.height) == 38 &&
                    static_cast<int>(std::lround(untuckedPanel.frame.origin.x)) ==
                        static_cast<int>(std::lround(expectedUntuckedFrame.origin.x)) &&
                    static_cast<int>(std::lround(untuckedPanel.frame.origin.y)) ==
                        static_cast<int>(std::lround(expectedUntuckedFrame.origin.y)),
                "untucked state and dragged position persist across restart");
        untuckedRestart.Hide();

        // 7. Off-screen persisted coordinates clamp cleanly to explicit bottom-right of visibleFrame on startup.
        [isolatedDefaults
            setObject:@"version=1\nhas_custom_position=1\nedge=right\nanchor_x=99999\nanchor_y=99999\nanchor_width=54\nanchor_height=38\ntucked=1\n"
               forKey:@"RemoteDesktopIndicatorPlacement"];
        macos::MacosLocalDisclosureAdapter clampedRestart([](std::uint64_t) {});
        Require(clampedRestart.BeginSession(203) && clampedRestart.Show(0, 0),
                "clamped restart opens cleanly");
        NSWindow *clampedPanel = nil;
        for (NSWindow *win in [NSApp windows]) {
          if ([win isKindOfClass:[NSPanel class]] && win.isVisible &&
              [win.contentView respondsToSelector:@selector(tuckRect)]) {
            clampedPanel = win;
          }
        }
        Require(clampedPanel != nil, "clamped panel visible");
        NSScreen *clampedScreen = clampedPanel.screen ?: [NSScreen mainScreen];
        if (clampedScreen != nil) {
          const NSRect vis = clampedScreen.visibleFrame;
          Require(NSContainsRect(vis, clampedPanel.frame) &&
                      static_cast<int>(std::lround(NSMaxX(clampedPanel.frame))) ==
                          static_cast<int>(std::lround(NSMaxX(vis))) &&
                      static_cast<int>(std::lround(NSMinY(clampedPanel.frame))) ==
                          static_cast<int>(std::lround(NSMinY(vis))) &&
                      static_cast<int>(clampedPanel.frame.size.width) == 10 &&
                      static_cast<int>(clampedPanel.frame.size.height) == 40,
                  "offscreen persisted anchor clamps explicitly to bottom-right sliver inside visibleFrame");
        }
        clampedRestart.Hide();

        // 8. Corrupt persisted value (including missing dimensions) fails closed to default compact pill.
        [isolatedDefaults setObject:@"version=1\nhas_custom_position=1\nedge=left\nanchor_x=20\nanchor_y=-400\ntucked=1\n"
                             forKey:@"RemoteDesktopIndicatorPlacement"];
        macos::MacosLocalDisclosureAdapter corruptRestart([](std::uint64_t) {});
        Require(corruptRestart.BeginSession(204) && corruptRestart.Show(0, 0),
                "corrupt placement falls back to fresh compact default");
        NSWindow *corruptPanel = nil;
        for (NSWindow *win in [NSApp windows]) {
          if ([win isKindOfClass:[NSPanel class]] && win.isVisible &&
              [win.contentView respondsToSelector:@selector(tuckRect)]) {
            corruptPanel = win;
          }
        }
        NSScreen *corruptScreen = corruptPanel.screen ?: [NSScreen mainScreen];
        const NSRect corruptVis =
            corruptScreen != nil ? corruptScreen.visibleFrame
                                 : NSMakeRect(0, 0, 1280, 800);
        Require(corruptPanel != nil &&
                    static_cast<int>(corruptPanel.frame.size.width) == 54 &&
                    static_cast<int>(corruptPanel.frame.size.height) == 38 &&
                    static_cast<int>(std::lround(corruptPanel.frame.origin.x)) ==
                        static_cast<int>(std::lround(NSMaxX(corruptVis))) - 54 - 14 &&
                    static_cast<int>(std::lround(corruptPanel.frame.origin.y)) ==
                        static_cast<int>(std::lround(NSMinY(corruptVis))) + 14,
                "missing-dimension persisted value resets to default bottom-right 54x38 compact");
        corruptRestart.Hide();

        // 9. Stacked vertical dual-display selection & monitor removal fallback through production helpers under ASAN/UBSAN.
        {
          const std::vector<macos::MacosScreenBounds> stackedScreens = {
              {{0, 0, 1280, 800}, {0, 40, 1280, 760}},
              {{0, 800, 1280, 800}, {0, 800, 1280, 775}},
          };
          const common::LocalIndicatorRect topWork{0, -1575, 1280, 775};
          common::LocalIndicatorAnchorState dragged{};
          // Drag near upper display at AppKit (400, 1200, 54, 38) -> top-down y = -(1200 + 38) = -1238.
          common::LocalIndicatorRecordDragAnchor(dragged, topWork,
                                                 {400, -1238, 54, 38});
          const auto persisted =
              common::LocalIndicatorPersistedStateFromAnchor(dragged, true);
          common::LocalIndicatorPersistedState parsed{};
          Require(common::LocalIndicatorParseState(
                      common::LocalIndicatorSerializeState(persisted), &parsed),
                  "stacked upper-display negative top-down coordinates serialize/parse cleanly");

          common::LocalIndicatorAnchorState restoredAnchor{};
          restoredAnchor.has_custom_position = parsed.has_custom_position;
          restoredAnchor.edge = parsed.edge;
          restoredAnchor.anchor_x = parsed.anchor_x;
          restoredAnchor.anchor_y = parsed.anchor_y;
          restoredAnchor.anchor_width = parsed.anchor_width;
          restoredAnchor.anchor_height = parsed.anchor_height;

          Require(macos::SelectMacosScreenIndexForAnchor(stackedScreens,
                                                         restoredAnchor) == 1,
                  "production screen selector picks upper display (index 1) for stacked vertical layout");
          std::size_t selectedIdx = 0;
          const auto restoredCompact = macos::RestoreMacosAnchorFrameOnScreens(
              stackedScreens, &restoredAnchor, 54, 38,
              common::LocalIndicatorDisplayMode::kCompact, 14, &selectedIdx);
          Require(selectedIdx == 1 && restoredCompact.x == 400 &&
                      restoredCompact.y == 1200 && restoredCompact.width == 54 &&
                      restoredCompact.height == 38,
                  "production restore places indicator on upper display at exact AppKit coordinates");

          // Remove upper display -> production selector falls back to lower display (index 0) and clamps inside visible_frame.
          const std::vector<macos::MacosScreenBounds> survivingScreens = {
              stackedScreens[0],
          };
          common::LocalIndicatorAnchorState unpluggedAnchor = restoredAnchor;
          Require(macos::SelectMacosScreenIndexForAnchor(survivingScreens,
                                                         unpluggedAnchor) == 0,
                  "removed upper display falls back to surviving lower display (index 0)");
          std::size_t fallbackIdx = 99;
          const auto clampedFallback = macos::RestoreMacosAnchorFrameOnScreens(
              survivingScreens, &unpluggedAnchor, 54, 38,
              common::LocalIndicatorDisplayMode::kCompact, 14, &fallbackIdx);
          Require(fallbackIdx == 0 && unpluggedAnchor.anchor_x == 400 &&
                      unpluggedAnchor.anchor_y == -800 &&
                      clampedFallback.x == 400 && clampedFallback.y == 762 &&
                      clampedFallback.width == 54 &&
                      clampedFallback.height == 38,
                  "removed upper display clamps indicator cleanly inside surviving lower display visibleFrame");

          // Overflow guard under UBSAN for INT_MIN/INT_MAX anchors.
          const common::LocalIndicatorRect bottomWork{0, -800, 1280, 760};
          common::LocalIndicatorAnchorState extreme{
              true, common::LocalIndicatorEdge::kRight, INT_MAX, INT_MIN, 76, 38};
          const auto ec = common::LocalIndicatorAnchorCenter(extreme);
          Require(ec.x == INT_MAX && ec.y == INT_MIN + 19,
                  "anchor center avoids signed overflow at INT_MIN/INT_MAX");
          const auto clampedExtreme = common::LocalIndicatorAnchorGeometry(
              bottomWork, 76, 38, common::LocalIndicatorDisplayMode::kCompact, 14, extreme);
          Require(clampedExtreme.x == 1280 - 76 && clampedExtreme.y == -800,
                  "anchor geometry clamps INT_MIN/INT_MAX safely into work area");
        }
      }
    }
    [isolatedDefaults removePersistentDomainForName:testSuite];
    unsetenv("IMCODES_DISCLOSURE_DEFAULTS_SUITE");
  }
#endif

  std::cout << "macOS local disclosure adapter tests passed\n";
  return 0;
}
