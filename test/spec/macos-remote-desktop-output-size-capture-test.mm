// Native test of the capture adapter's output-size switching with an injected
// backend: no screen is captured and no permission is involved.
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <iostream>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "cg_display_stream_backend.h"
#include "screen_capture_kit_adapter.h"

namespace capture = imcodes::remote_desktop::macos;
namespace common = imcodes::remote_desktop::common;

namespace {

bool Check(bool condition, const char* message) {
  if (!condition) std::cerr << "FAIL: " << message << '\n';
  return condition;
}

bool WaitFor(const std::function<bool()>& condition, int milliseconds = 4000) {
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(milliseconds);
  while (std::chrono::steady_clock::now() < deadline) {
    if (condition()) return true;
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
  }
  return condition();
}

std::string Size(common::PixelSize size) {
  return std::to_string(size.width) + "x" + std::to_string(size.height);
}

class Log {
 public:
  void Add(std::string line) {
    std::lock_guard lock(mutex_);
    lines_.push_back(std::move(line));
  }
  std::vector<std::string> Snapshot() const {
    std::lock_guard lock(mutex_);
    return lines_;
  }
  std::size_t Count(const std::string& line) const {
    std::size_t count = 0;
    for (const auto& entry : Snapshot()) count += entry == line ? 1U : 0U;
    return count;
  }
  long IndexOf(const std::string& line) const {
    const auto lines = Snapshot();
    for (std::size_t i = 0; i < lines.size(); ++i) {
      if (lines[i] == line) return static_cast<long>(i);
    }
    return -1;
  }

 private:
  mutable std::mutex mutex_;
  std::vector<std::string> lines_;
};

class FakeStream final : public capture::ScreenCaptureKitBackendStream {
 public:
  FakeStream(Log* log,
             common::PixelSize size,
             bool first_frame_ok,
             int block_ms,
             capture::ScreenCaptureKitBackendErrorSink error_sink,
             bool warmup_triggers_error,
             bool error_after_first_frame_ok,
             bool stop_triggers_error,
             bool supports_audio)
      : log_(log),
        size_(size),
        first_frame_ok_(first_frame_ok),
        block_ms_(block_ms),
        error_sink_(std::move(error_sink)),
        warmup_triggers_error_(warmup_triggers_error),
        error_after_first_frame_ok_(error_after_first_frame_ok),
        stop_triggers_error_(stop_triggers_error),
        supports_audio_(supports_audio) {}
  bool Start(std::uint32_t, std::string*) override {
    log_->Add("start " + Size(size_));
    return true;
  }
  bool WaitForFirstFrame(std::uint32_t, std::string* error) override {
    log_->Add("first-frame-begin " + Size(size_));
    // Stands in for a capture API that is slow to deliver its first frame.
    if (block_ms_ > 0) std::this_thread::sleep_for(std::chrono::milliseconds(block_ms_));
    log_->Add("first-frame " + Size(size_));
    if (first_frame_ok_ && error_after_first_frame_ok_ && error_sink_) {
      error_sink_(capture::CaptureError{
          capture::CaptureErrorCode::kStreamStopped,
          "fake SCStream didStopWithError after first frame"});
    }
    if (!first_frame_ok_) {
      if (warmup_triggers_error_ && error_sink_) {
        error_sink_(capture::CaptureError{
            capture::CaptureErrorCode::kStreamStopped,
            "fake warmup SCStream didStopWithError"});
      }
      if (error != nullptr) *error = "fake first-frame timeout";
    }
    return first_frame_ok_;
  }
  void Stop(std::uint32_t) noexcept override {
    log_->Add("stop " + Size(size_));
    if (stop_triggers_error_ && error_sink_) {
      error_sink_(capture::CaptureError{
          capture::CaptureErrorCode::kStreamStopped,
          "fake stop SCStream didStopWithError"});
    }
  }
  bool SupportsAudio() const noexcept override { return supports_audio_; }
  void SetAudioEnabledAsync(
      bool enabled,
      std::function<void(bool)> completion) noexcept override {
    if (completion) {
      completion(supports_audio_ && enabled);
    }
  }

 private:
  Log* log_;
  common::PixelSize size_;
  bool first_frame_ok_;
  int block_ms_;
  capture::ScreenCaptureKitBackendErrorSink error_sink_;
  bool warmup_triggers_error_;
  bool error_after_first_frame_ok_;
  bool stop_triggers_error_;
  bool supports_audio_;
};

class FakeBackend final : public capture::ScreenCaptureKitBackend {
 public:
  explicit FakeBackend(bool supports_output_size) : supports_(supports_output_size) {}
  Log log;
  std::atomic<bool> next_first_frame_ok{true};
  std::atomic<bool> next_warmup_triggers_error{false};
  std::atomic<bool> next_error_after_first_frame_ok{false};
  std::atomic<bool> stop_triggers_error{false};
  bool supports_audio = false;
  // The next created stream takes this long to deliver its first frame.
  std::atomic<int> next_block_first_frame_ms{0};
  std::mutex sinks_mutex;
  std::vector<capture::ScreenCaptureKitBackendFrameSink> frame_sinks;
  std::vector<capture::ScreenCaptureKitBackendErrorSink> error_sinks;
  // Whether this backend can deliver NV12, and the pixel format of every stream
  // it was asked to create (in order).
  bool supports_nv12 = false;
  std::vector<common::PixelFormat> requested_formats;

  bool SupportsAudio() const noexcept override { return supports_audio; }
  bool SupportsOutputSize() const noexcept override { return supports_; }
  bool SupportsPixelFormat(common::PixelFormat format) const noexcept override {
    return format == common::PixelFormat::kBgra8888 ||
           (supports_nv12 && format == common::PixelFormat::kNv12);
  }
  common::ReadinessState ProbeReadiness() noexcept override { return common::ReadinessState::kReady; }
  bool EnumerateDisplays(std::uint32_t, std::uint32_t,
                         std::vector<capture::ScreenCaptureKitBackendDisplay>* out,
                         capture::CaptureError* error) override {
    out->push_back(capture::ScreenCaptureKitBackendDisplay{
        .native_display_id = 7,
        .encoded_pixels = {5120, 2700},
        .logical_input_bounds = {0, 0, 2560, 1350},
        .scale = 2.0,
        .rotation = common::DisplayRotation::k0,
        .cursor_supported = true,
    });
    *error = {};
    return true;
  }
  std::unique_ptr<capture::ScreenCaptureKitBackendStream> CreateStream(
      const capture::ScreenCaptureKitStreamConfiguration& configuration,
      capture::ScreenCaptureKitBackendFrameSink frame_sink,
      capture::ScreenCaptureKitBackendErrorSink error_sink,
      capture::CaptureError* error) override {
    log.Add("create " + Size(configuration.encoded_pixels));
    capture::ScreenCaptureKitBackendErrorSink stream_error_sink = error_sink;
    {
      std::lock_guard lock(sinks_mutex);
      frame_sinks.push_back(std::move(frame_sink));
      error_sinks.push_back(std::move(error_sink));
      requested_formats.push_back(configuration.pixel_format);
    }
    *error = {};
    return std::make_unique<FakeStream>(
        &log, configuration.encoded_pixels,
        next_first_frame_ok.exchange(true),
        next_block_first_frame_ms.exchange(0),
        std::move(stream_error_sink),
        next_warmup_triggers_error.exchange(false),
        next_error_after_first_frame_ok.exchange(false),
        stop_triggers_error.load(),
        supports_audio);
  }

 private:
  bool supports_;
};

struct Rig {
  FakeBackend* backend = nullptr;
  std::unique_ptr<capture::ScreenCaptureKitAdapter> adapter;
  common::DisplayTopology display;
};

bool MakeRig(Rig* rig, bool supports_output_size, bool start = true) {
  auto backend = std::make_unique<FakeBackend>(supports_output_size);
  rig->backend = backend.get();
  rig->adapter = std::make_unique<capture::ScreenCaptureKitAdapter>(
      3, std::move(backend),
      capture::ScreenCaptureKitLimits{.enumeration_timeout_ms = 100,
                                      .stream_start_timeout_ms = 100,
                                      .first_frame_timeout_ms = 100,
                                      .stream_stop_timeout_ms = 100,
                                      .frame_rate = 30,
                                      .max_displays = 4,
                                      .max_pending_frames = 2});
  const auto topology = rig->adapter->EnumerateTopology();
  if (!Check(topology.has_value() && !topology->displays.empty(), "topology")) return false;
  rig->display = topology->displays[0];
  if (!start) return true;
  return Check(rig->adapter->Start(rig->display, [](common::CapturedFrame) {}), "start");
}

bool TestBackendWithoutSupportKeepsTheNativeStreamAlone() {
  Rig rig;
  if (!MakeRig(&rig, /*supports_output_size=*/false)) return false;
  const bool ok =
      Check(!rig.adapter->SupportsOutputSize(), "no support is reported") &&
      Check(!rig.adapter->SetOutputSize({2560, 1350}), "SetOutputSize is refused") &&
      Check(!rig.adapter->OutputSize().has_value(), "output size stays native (empty)") &&
      Check(rig.backend->log.Count("create 5120x2700") == 1, "one native stream") &&
      Check(rig.backend->log.Snapshot().size() == 4, "create/start/first-frame only: nothing else was created");
  rig.adapter->Stop();
  return ok;
}

bool TestSwitchIsMakeBeforeBreak() {
  Rig rig;
  if (!MakeRig(&rig, true)) return false;
  if (!Check(rig.adapter->SupportsOutputSize(), "support is reported") ||
      !Check(!rig.adapter->OutputSize().has_value(), "starts at the native size") ||
      !Check(rig.adapter->SetOutputSize({2560, 1350}), "request accepted")) {
    return false;
  }
  if (!Check(WaitFor([&] {
        const auto size = rig.adapter->OutputSize();
        return size.has_value() && size->width == 2560 && size->height == 1350;
      }),
             "output size reaches 2560x1350")) {
    return false;
  }
  const bool old_stopped = WaitFor([&] { return rig.backend->log.Count("stop 5120x2700") == 1; });
  const long new_first = rig.backend->log.IndexOf("first-frame 2560x1350");
  const long old_stop = rig.backend->log.IndexOf("stop 5120x2700");
  const bool ok = Check(old_stopped, "the old stream is stopped") &&
                  Check(new_first >= 0 && old_stop > new_first,
                        "the old stream stops only after the new one delivered its first frame") &&
                  Check(rig.backend->log.Count("create 2560x1350") == 1, "exactly one new stream");
  rig.adapter->Stop();
  return ok && Check(rig.backend->log.Count("stop 2560x1350") == 1, "Stop stops the current stream once") &&
         Check(!rig.adapter->OutputSize().has_value(), "no output size after Stop");
}

bool TestSameSizeIsIdempotentAndNeverUpscales() {
  Rig rig;
  if (!MakeRig(&rig, true)) return false;
  rig.adapter->SetOutputSize({1920, 1012});
  if (!Check(WaitFor([&] { return rig.adapter->OutputSize().has_value(); }), "switched")) return false;
  const auto creates_before = rig.backend->log.Count("create 1920x1012");
  const bool again = rig.adapter->SetOutputSize({1920, 1012});
  std::this_thread::sleep_for(std::chrono::milliseconds(100));
  bool ok = Check(again, "same size is accepted") &&
            Check(creates_before == 1 && rig.backend->log.Count("create 1920x1012") == 1,
                  "same size creates no second stream");
  // Asking for more than native is the native stream: the switch goes back.
  ok = ok && Check(rig.adapter->SetOutputSize({9999, 9999}), "oversize request accepted (clamped)");
  ok = ok && Check(WaitFor([&] { return !rig.adapter->OutputSize().has_value(); }),
                   "an oversize request returns to the native size (empty)");
  ok = ok && Check(rig.backend->log.Count("create 5120x2700") == 2,
                   "never a stream larger than native");
  rig.adapter->Stop();
  return ok;
}

bool TestFailedSwitchKeepsTheRunningStream() {
  Rig rig;
  if (!MakeRig(&rig, true)) return false;
  rig.backend->next_first_frame_ok = false;
  if (!Check(rig.adapter->SetOutputSize({2560, 1350}), "request accepted")) return false;
  if (!Check(WaitFor([&] { return rig.backend->log.Count("stop 2560x1350") == 1; }),
             "the failed new stream is torn down")) {
    return false;
  }
  bool ok = Check(!rig.adapter->OutputSize().has_value(), "still native: the old stream keeps running") &&
            Check(rig.backend->log.Count("stop 5120x2700") == 0, "the old stream was not stopped");
  // A later request can succeed.
  ok = ok && Check(rig.adapter->SetOutputSize({2560, 1350}), "request accepted again") &&
       Check(WaitFor([&] { return rig.adapter->OutputSize().has_value(); }), "the retry succeeds");
  rig.adapter->Stop();
  return ok;
}

bool TestNotRunningRefusesAndStopCancelsAQueuedSwitch() {
  Rig rig;
  if (!MakeRig(&rig, true, /*start=*/false)) return false;
  if (!Check(!rig.adapter->SetOutputSize({2560, 1350}), "refused before Start")) return false;
  if (!Check(rig.adapter->Start(rig.display, [](common::CapturedFrame) {}), "start")) return false;
  rig.adapter->SetOutputSize({2560, 1350});
  rig.adapter->Stop();
  // Whatever the race, after Stop nothing keeps running and nothing is reported.
  const bool settled = WaitFor([&] {
    const auto lines = rig.backend->log.Snapshot();
    std::size_t starts = 0, stops = 0;
    for (const auto& line : lines) {
      if (line.rfind("start ", 0) == 0) ++starts;
      if (line.rfind("stop ", 0) == 0) ++stops;
    }
    return starts == stops;
  });
  return Check(settled, "every started stream is stopped") &&
         Check(!rig.adapter->OutputSize().has_value(), "no output size after Stop") &&
         Check(!rig.adapter->SetOutputSize({2560, 1350}), "refused after Stop");
}

class Bytes final : public common::FrameStorage {
 public:
  Bytes() : bytes_(64, std::byte{0x2a}) {}
  const std::byte* data() const noexcept override { return bytes_.data(); }
  std::size_t size() const noexcept override { return bytes_.size(); }

 private:
  std::vector<std::byte> bytes_;
};

common::CapturedFrame TinyFrame() {
  return common::CapturedFrame{
      .encoded_pixels = {4, 4},
      .pixel_format = common::PixelFormat::kBgra8888,
      .row_bytes = 16,
      .capture_time_us = 10,
      .color_primaries = common::ColorPrimaries::kDisplayP3,
      .storage = std::make_shared<Bytes>(),
  };
}

bool TestStopDoesNotWaitForASlowRetarget() {
  Rig rig;
  if (!MakeRig(&rig, true)) return false;
  rig.backend->next_block_first_frame_ms = 1500;
  if (!Check(rig.adapter->SetOutputSize({2560, 1350}), "request accepted")) return false;
  if (!Check(WaitFor([&] { return rig.backend->log.Count("first-frame-begin 2560x1350") == 1; }),
             "the retarget is waiting for its first frame")) {
    return false;
  }
  const auto before = std::chrono::steady_clock::now();
  rig.adapter->Stop();
  const auto waited = std::chrono::duration_cast<std::chrono::milliseconds>(
                          std::chrono::steady_clock::now() - before).count();
  bool ok = Check(waited < 700, "Stop() returns without waiting for the slow retarget");
  ok = ok && Check(WaitFor([&] { return rig.backend->log.Count("stop 2560x1350") == 1; }, 5000),
                   "the late stream is stopped, not installed");
  ok = ok && Check(!rig.adapter->OutputSize().has_value(), "no output size after Stop");
  return ok && Check(rig.backend->log.Count("stop 5120x2700") == 1, "the running stream was stopped once by Stop()");
}

bool TestARequestBeforeStartIsAppliedWhenTheCaptureStarts() {
  Rig rig;
  if (!MakeRig(&rig, true, /*start=*/false)) return false;
  if (!Check(!rig.adapter->SetOutputSize({2560, 1350}), "refused while not running (but remembered)")) return false;
  if (!Check(rig.adapter->Start(rig.display, [](common::CapturedFrame) {}), "start")) return false;
  const bool ok =
      Check(WaitFor([&] {
              const auto size = rig.adapter->OutputSize();
              return size.has_value() && size->width == 2560 && size->height == 1350;
            }),
            "the early request takes effect after Start without another request") &&
      Check(rig.backend->log.Count("create 2560x1350") == 1, "exactly one retarget stream");
  rig.adapter->Stop();
  return ok;
}

bool TestAStoppedCapturesRequestIsNotCarriedIntoTheNextOne() {
  Rig rig;
  if (!MakeRig(&rig, true)) return false;
  rig.adapter->Stop();
  rig.adapter->SetOutputSize({2560, 1350});  // refused, but remembered...
  rig.adapter->Stop();                       // ...and a Stop forgets it
  if (!Check(rig.adapter->Start(rig.display, [](common::CapturedFrame) {}), "restart")) return false;
  std::this_thread::sleep_for(std::chrono::milliseconds(150));
  const bool ok = Check(!rig.adapter->OutputSize().has_value(), "a forgotten request is not applied to the next capture") &&
                  Check(rig.backend->log.Count("create 2560x1350") == 0, "no retarget stream was made");
  rig.adapter->Stop();
  return ok;
}

bool TestAStaleStreamNeverFeedsTheNextSession() {
  Rig rig;
  if (!MakeRig(&rig, true)) return false;
  rig.adapter->Stop();
  std::atomic<int> received{0};
  if (!Check(rig.adapter->Start(rig.display, [&](common::CapturedFrame) { ++received; }), "restart")) return false;
  capture::ScreenCaptureKitBackendFrameSink first_session_sink;
  capture::ScreenCaptureKitBackendFrameSink second_session_sink;
  {
    std::lock_guard lock(rig.backend->sinks_mutex);
    if (!Check(rig.backend->frame_sinks.size() == 2, "two sessions created two streams")) return false;
    first_session_sink = rig.backend->frame_sinks.front();
    second_session_sink = rig.backend->frame_sinks.back();
  }
  first_session_sink(TinyFrame());
  const bool stale_ignored = Check(received == 0, "a frame from the first session's stream is ignored") &&
                             Check(rig.adapter->Statistics().ignored_late_frames >= 1,
                                   "...and counted as a late frame");
  second_session_sink(TinyFrame());
  const bool current_delivered = Check(received == 1, "a frame from the current stream is delivered");
  rig.adapter->Stop();
  return stale_ignored && current_delivered;
}

std::vector<common::PixelFormat> Formats(Rig& rig) {
  std::lock_guard lock(rig.backend->sinks_mutex);
  return rig.backend->requested_formats;
}

bool TestAFormatTheBackendCanDeliverReachesEveryStream() {
  Rig rig;
  if (!MakeRig(&rig, true, /*start=*/false)) return false;
  rig.backend->supports_nv12 = true;
  if (!Check(rig.adapter->SetPixelFormat(common::PixelFormat::kNv12), "NV12 accepted before Start")) return false;
  if (!Check(rig.adapter->Start(rig.display, [](common::CapturedFrame) {}), "start")) return false;
  if (!Check(rig.adapter->SetOutputSize({2560, 1350}), "retarget")) return false;
  if (!Check(WaitFor([&] { return rig.adapter->OutputSize().has_value(); }), "retargeted")) return false;
  const auto formats = Formats(rig);
  const bool ok = Check(formats.size() == 2, "the initial and the retarget stream") &&
                  Check(formats[0] == common::PixelFormat::kNv12 && formats[1] == common::PixelFormat::kNv12,
                        "both streams are asked for NV12");
  rig.adapter->Stop();
  return ok;
}

bool TestABackendWithoutTheFormatKeepsDeliveringBgra() {
  Rig rig;
  if (!MakeRig(&rig, true, /*start=*/false)) return false;
  const bool ok = Check(!rig.adapter->SetPixelFormat(common::PixelFormat::kNv12), "NV12 refused: the backend cannot deliver it") &&
                  Check(rig.adapter->SetPixelFormat(common::PixelFormat::kBgra8888), "BGRA is always available") &&
                  Check(rig.adapter->Start(rig.display, [](common::CapturedFrame) {}), "start") &&
                  Check(Formats(rig).size() == 1 && Formats(rig)[0] == common::PixelFormat::kBgra8888, "BGRA stream");
  rig.adapter->Stop();
  return ok;
}

bool TestTheDefaultIsBgraAndARunningStreamKeepsItsFormat() {
  Rig rig;
  if (!MakeRig(&rig, true)) return false;  // started without ever asking for a format
  rig.backend->supports_nv12 = true;
  const bool ok = Check(Formats(rig).size() == 1 && Formats(rig)[0] == common::PixelFormat::kBgra8888, "default is BGRA") &&
                  Check(!rig.adapter->SetPixelFormat(common::PixelFormat::kNv12), "a running stream's format does not change");
  rig.adapter->Stop();
  // Stopped: the next Start may take another format.
  return ok && Check(rig.adapter->SetPixelFormat(common::PixelFormat::kNv12), "accepted again once stopped");
}

bool TestCgDisplayStreamLifecycleTeardownAndReentrancy() {
  class SeedBytes final : public common::FrameStorage {
   public:
    SeedBytes() : bytes_(64, std::byte{0x22}) {}
    const std::byte* data() const noexcept override { return bytes_.data(); }
    std::size_t size() const noexcept override { return bytes_.size(); }
   private:
    std::vector<std::byte> bytes_;
  };
  auto make_seed = []() {
    return common::CapturedFrame{
        .encoded_pixels = {4, 4},
        .pixel_format = common::PixelFormat::kBgra8888,
        .row_bytes = 16,
        .capture_time_us = 1000,
        .color_primaries = common::ColorPrimaries::kBt709,
        .storage = std::make_shared<SeedBytes>(),
    };
  };

  // 1. Concurrent Stop(0) + immediate destruction while repeat callbacks are queued
  //    must never UAF, call sink after Stop(), or trigger std::terminate().
  for (int iter = 0; iter < 10; ++iter) {
    std::atomic<bool> stopped{false};
    std::atomic<bool> post_stop_delivery{false};
    std::function<void(common::CapturedFrame)> deliver_seed;
    std::function<void()> trigger_repeat;
    auto stream = capture::CreateCgDisplayStreamLifecycleTestStream(
        [&](common::CapturedFrame) {
          if (stopped.load(std::memory_order_acquire)) {
            post_stop_delivery.store(true, std::memory_order_release);
          }
        },
        [](capture::CaptureError) {},
        &deliver_seed,
        &trigger_repeat);
    if (!Check(stream != nullptr && deliver_seed && trigger_repeat,
               "test stream factory must succeed")) {
      return false;
    }
    deliver_seed(make_seed());
    trigger_repeat();
    stream->Stop(0);
    stopped.store(true, std::memory_order_release);
    stream.reset();
    trigger_repeat();
    std::this_thread::sleep_for(std::chrono::milliseconds(20));
    if (!Check(!post_stop_delivery.load(std::memory_order_acquire),
               "stopped CGDisplayStreamHandle must never invoke sink after Stop")) {
      return false;
    }
  }

  // 2. Re-entrant Stop() called inside frame_sink on to.aidesk.remote-desktop.cgdisplaystream
  //    must return immediately without self-deadlocking on dispatch_semaphore_wait.
  std::unique_ptr<capture::ScreenCaptureKitBackendStream> reentrant_stream;
  std::atomic<bool> reentrant_stop_finished{false};
  std::function<void(common::CapturedFrame)> deliver_seed;
  reentrant_stream = capture::CreateCgDisplayStreamLifecycleTestStream(
      [&](common::CapturedFrame) {
        if (reentrant_stream) {
          reentrant_stream->Stop(2'000);
          reentrant_stop_finished.store(true, std::memory_order_release);
        }
      },
      [](capture::CaptureError) {},
      &deliver_seed,
      nullptr);
  deliver_seed(make_seed());
  if (!Check(WaitFor([&] { return reentrant_stop_finished.load(std::memory_order_acquire); }, 2000),
             "re-entrant Stop() on cgdisplaystream queue must not self-deadlock")) {
    return false;
  }
  reentrant_stream.reset();

#if defined(__cpp_exceptions)
  // 3. Exceptions thrown while copying or invoking frame_sink / error_sink on
  //    to.aidesk.remote-desktop.cgdisplaystream must be contained at the GCD
  //    entry boundary without std::terminate(), and must always restore pending_.
  struct ThrowingCopyCallable {
    std::atomic<int>* calls = nullptr;
    bool throw_on_copy = false;
    ThrowingCopyCallable(std::atomic<int>* c, bool toc)
        : calls(c), throw_on_copy(toc) {}
    ThrowingCopyCallable(ThrowingCopyCallable&&) noexcept = default;
    ThrowingCopyCallable(const ThrowingCopyCallable& other)
        : calls(other.calls), throw_on_copy(other.throw_on_copy) {
      if (throw_on_copy) {
        if (calls != nullptr) calls->fetch_add(1, std::memory_order_relaxed);
        throw std::runtime_error("copy_boom");
      }
    }
    void operator()(common::CapturedFrame) const {
      if (calls != nullptr) calls->fetch_add(1, std::memory_order_relaxed);
      throw std::runtime_error("frame_sink_boom");
    }
    void operator()(capture::CaptureError) const {
      if (calls != nullptr) calls->fetch_add(1, std::memory_order_relaxed);
      throw std::runtime_error("error_sink_boom");
    }
  };

  {
    std::atomic<int> invoke_count{0};
    std::atomic<int> error_count{0};
    std::function<void(common::CapturedFrame)> throw_deliver;
    std::function<void()> throw_repeat;
    std::function<void(const char*)> throw_error;
    auto throw_stream = capture::CreateCgDisplayStreamLifecycleTestStream(
        ThrowingCopyCallable{&invoke_count, /*throw_on_copy=*/false},
        ThrowingCopyCallable{&error_count, /*throw_on_copy=*/false},
        &throw_deliver,
        &throw_repeat,
        &throw_error);
    // Run > max_pending_ (2) throwing frames + repeats + errors to prove
    // pending_ is released on unwind and std::terminate() never triggers.
    for (int i = 0; i < 4; ++i) {
      throw_deliver(make_seed());
      throw_repeat();
      throw_error("simulated_error");
    }
    if (!Check(WaitFor([&] {
                 return invoke_count.load(std::memory_order_acquire) >= 4 &&
                        error_count.load(std::memory_order_acquire) >= 4;
               }, 2000),
               "throwing frame_sink/error_sink must stay contained and not leak pending_")) {
      return false;
    }
    throw_stream->Stop(2'000);
    throw_stream.reset();
  }

  {
    std::atomic<int> copy_attempts{0};
    std::atomic<int> error_copy_attempts{0};
    std::function<void(common::CapturedFrame)> copy_deliver;
    std::function<void(const char*)> copy_error;
    auto copy_throw_stream = capture::CreateCgDisplayStreamLifecycleTestStream(
        ThrowingCopyCallable{&copy_attempts, /*throw_on_copy=*/true},
        ThrowingCopyCallable{&error_copy_attempts, /*throw_on_copy=*/true},
        &copy_deliver,
        nullptr,
        &copy_error);
    copy_deliver(make_seed());
    copy_error("copy_error_boom");
    if (!Check(WaitFor([&] {
                 return copy_attempts.load(std::memory_order_acquire) >= 1 &&
                        error_copy_attempts.load(std::memory_order_acquire) >= 1;
               }, 2000),
               "sink copy constructor throw inside DeliverFrame/Fail must not terminate")) {
      return false;
    }
    copy_throw_stream->Stop(2'000);
    copy_throw_stream.reset();
  }
#endif

  return true;
}

bool TestRetargetPreviousStreamStopErrorDoesNotKillNewStream() {
  std::atomic<int> received{0};
  Rig rig;
  if (!MakeRig(&rig, true, /*start=*/false)) return false;
  rig.backend->stop_triggers_error = true;
  if (!Check(rig.adapter->Start(rig.display, [&](common::CapturedFrame) { ++received; }),
             "start for retarget stop-error counterfactual")) {
    return false;
  }

  // 1. Resolution retarget: previous->Stop() fires kStreamStopped -> must NOT kill new stream.
  if (!Check(rig.adapter->SetOutputSize({2560, 1350}), "resolution retarget accepted") ||
      !Check(WaitFor([&] {
               const auto size = rig.adapter->OutputSize();
               return size.has_value() && size->width == 2560 && size->height == 1350 &&
                      rig.backend->log.Count("stop 5120x2700") == 1;
             }),
             "resolution retarget switched and stopped previous")) {
    return false;
  }
  if (!Check(rig.adapter->LastError().code == capture::CaptureErrorCode::kNone,
             "previous->Stop kStreamStopped during resolution switch must not fail adapter")) {
    return false;
  }
  capture::ScreenCaptureKitBackendFrameSink old_sink;
  capture::ScreenCaptureKitBackendFrameSink res_sink;
  {
    std::lock_guard lock(rig.backend->sinks_mutex);
    if (!Check(rig.backend->frame_sinks.size() == 2, "two streams after resolution retarget")) {
      return false;
    }
    old_sink = rig.backend->frame_sinks[0];
    res_sink = rig.backend->frame_sinks[1];
  }
  old_sink(TinyFrame());
  res_sink(TinyFrame());
  if (!Check(received == 1, "retired stream frame is ignored and new stream delivers")) {
    return false;
  }

  // 2. FPS retarget: previous->Stop() fires kStreamStopped -> must NOT kill new stream.
  if (!Check(rig.adapter->SetFrameRate(60), "fps retarget accepted") ||
      !Check(WaitFor([&] { return rig.backend->log.Count("stop 2560x1350") == 1; }),
             "fps retarget stopped previous 2560x1350 stream")) {
    return false;
  }
  if (!Check(rig.adapter->LastError().code == capture::CaptureErrorCode::kNone,
             "previous->Stop kStreamStopped during fps switch must not fail adapter")) {
    return false;
  }
  capture::ScreenCaptureKitBackendFrameSink fps_sink;
  {
    std::lock_guard lock(rig.backend->sinks_mutex);
    if (!Check(rig.backend->frame_sinks.size() == 3, "three streams after fps retarget")) {
      return false;
    }
    fps_sink = rig.backend->frame_sinks[2];
  }
  res_sink(TinyFrame());
  fps_sink(TinyFrame());
  if (!Check(received == 2, "only current stream after fps switch delivers")) {
    return false;
  }

  // 3. Rapid consecutive retargets + normal Stop(): none may report kStreamStopped.
  (void)rig.adapter->SetOutputSize({1920, 1080});
  (void)rig.adapter->SetFrameRate(120);
  (void)rig.adapter->SetOutputSize({1280, 720});
  if (!Check(WaitFor([&] {
               const auto size = rig.adapter->OutputSize();
               return size.has_value() && size->width == 1280 && size->height == 720 &&
                      rig.backend->log.Count("first-frame 1280x720") == 1;
             }),
             "rapid consecutive retargets settle on 1280x720")) {
    return false;
  }
  capture::ScreenCaptureKitBackendFrameSink latest_sink;
  {
    std::lock_guard lock(rig.backend->sinks_mutex);
    latest_sink = rig.backend->frame_sinks.back();
  }
  latest_sink(TinyFrame());
  if (!Check(received == 3 && rig.adapter->LastError().code == capture::CaptureErrorCode::kNone,
             "rapid retargets keep session alive without error")) {
    return false;
  }
  rig.adapter->Stop();
  return Check(rig.adapter->LastError().code == capture::CaptureErrorCode::kNone,
               "normal Stop() teardown error_sink must not pollute LastError");
}

bool TestRetargetWarmupFailureErrorDoesNotKillHealthyStream() {
  std::atomic<int> received{0};
  Rig rig;
  if (!MakeRig(&rig, true, /*start=*/false)) return false;
  rig.backend->stop_triggers_error = true;
  if (!Check(rig.adapter->Start(rig.display, [&](common::CapturedFrame) { ++received; }),
             "start for warmup failure counterfactual")) {
    return false;
  }
  rig.backend->next_first_frame_ok = false;
  rig.backend->next_warmup_triggers_error = true;
  if (!Check(rig.adapter->SetOutputSize({2560, 1350}), "retarget accepted") ||
      !Check(WaitFor([&] { return rig.backend->log.Count("stop 2560x1350") == 1; }),
             "failed fresh stream stopped")) {
    return false;
  }
  if (!Check(rig.adapter->LastError().code == capture::CaptureErrorCode::kNone,
             "fresh warmup/stop kStreamStopped must not kill healthy running stream") ||
      !Check(!rig.adapter->OutputSize().has_value(),
             "output size stays native after failed warmup") ||
      !Check(rig.backend->log.Count("stop 5120x2700") == 0,
             "healthy stream was never stopped")) {
    return false;
  }
  capture::ScreenCaptureKitBackendFrameSink healthy_sink;
  {
    std::lock_guard lock(rig.backend->sinks_mutex);
    healthy_sink = rig.backend->frame_sinks.front();
  }
  healthy_sink(TinyFrame());
  const bool ok = Check(received == 1, "healthy stream keeps delivering after failed fresh retarget");
  rig.adapter->Stop();
  return ok;
}

bool TestActiveStreamStopErrorStillFailsAfterRetarget() {
  std::atomic<int> received{0};
  Rig rig;
  if (!MakeRig(&rig, true, /*start=*/false)) return false;
  rig.backend->stop_triggers_error = true;
  if (!Check(rig.adapter->Start(rig.display, [&](common::CapturedFrame) { ++received; }),
             "start for active stream failure test")) {
    return false;
  }
  if (!Check(rig.adapter->SetOutputSize({2560, 1350}), "retarget accepted") ||
      !Check(WaitFor([&] {
               const auto size = rig.adapter->OutputSize();
               return size.has_value() && size->width == 2560 && size->height == 1350 &&
                      rig.backend->log.Count("stop 5120x2700") == 1;
             }),
             "retarget completed")) {
    return false;
  }
  if (!Check(rig.adapter->LastError().code == capture::CaptureErrorCode::kNone,
             "no error right after retarget")) {
    return false;
  }
  capture::ScreenCaptureKitBackendFrameSink active_frame_sink;
  capture::ScreenCaptureKitBackendErrorSink active_error_sink;
  {
    std::lock_guard lock(rig.backend->sinks_mutex);
    if (!Check(rig.backend->error_sinks.size() == 2, "two error sinks recorded")) return false;
    active_frame_sink = rig.backend->frame_sinks[1];
    active_error_sink = rig.backend->error_sinks[1];
  }
  active_error_sink(capture::CaptureError{
      capture::CaptureErrorCode::kStreamStopped,
      "real active stream failure"});
  active_frame_sink(TinyFrame());
  const bool ok =
      Check(rig.adapter->LastError().code == capture::CaptureErrorCode::kStreamStopped,
            "real kStreamStopped from current active stream still propagates") &&
      Check(received == 0, "delivery stops after active stream failure");
  rig.adapter->Stop();
  return ok;
}

bool TestRetargetCandidateErrorAfterFirstFrameBeforeHandoffKeepsOldStream() {
  std::atomic<int> received{0};
  Rig rig;
  if (!MakeRig(&rig, true, /*start=*/false)) return false;
  rig.backend->stop_triggers_error = true;
  if (!Check(rig.adapter->Start(rig.display, [&](common::CapturedFrame) { ++received; }),
             "start for post-first-frame handoff error counterfactual")) {
    return false;
  }
  rig.backend->next_error_after_first_frame_ok = true;
  if (!Check(rig.adapter->SetOutputSize({2560, 1350}), "retarget accepted") ||
      !Check(WaitFor([&] { return rig.backend->log.Count("stop 2560x1350") == 1; }),
             "candidate that failed after first frame must be stopped before swap")) {
    return false;
  }
  if (!Check(rig.adapter->LastError().code == capture::CaptureErrorCode::kNone,
             "candidate post-first-frame error must not fail healthy session") ||
      !Check(!rig.adapter->OutputSize().has_value(),
             "adapter must not switch output size onto terminated candidate") ||
      !Check(rig.backend->log.Count("stop 5120x2700") == 0,
             "healthy old stream must stay running")) {
    return false;
  }
  capture::ScreenCaptureKitBackendFrameSink healthy_sink;
  {
    std::lock_guard lock(rig.backend->sinks_mutex);
    healthy_sink = rig.backend->frame_sinks.front();
  }
  healthy_sink(TinyFrame());
  const bool ok = Check(received == 1, "healthy old stream keeps delivering after candidate handoff abort");
  rig.adapter->Stop();
  return ok;
}

bool RunPausedOldCallbacksAcrossRetargetHandoffCase(bool force_retarget_failure) {
  std::atomic<int> received{0};
  Rig rig;
  if (!MakeRig(&rig, true, /*start=*/false)) return false;
  if (!Check(rig.adapter->Start(rig.display, [&](common::CapturedFrame) { ++received; }),
             "start for paused-callback handoff counterfactual")) {
    return false;
  }

  capture::ScreenCaptureKitBackendFrameSink old_frame_sink;
  capture::ScreenCaptureKitBackendErrorSink old_error_sink;
  {
    std::lock_guard lock(rig.backend->sinks_mutex);
    old_frame_sink = rig.backend->frame_sinks[0];
    old_error_sink = rig.backend->error_sinks[0];
  }

  std::mutex barrier_mutex;
  std::condition_variable barrier_cv;
  int paused_count = 0;
  bool release_barrier = false;
  rig.adapter->SetSinkCallbackHookForTest([&] {
    std::unique_lock lock(barrier_mutex);
    ++paused_count;
    barrier_cv.notify_all();
    barrier_cv.wait(lock, [&] { return release_barrier; });
  });

  std::thread err_thread([&] {
    old_error_sink(capture::CaptureError{
        capture::CaptureErrorCode::kStreamStopped,
        "old error entered before retarget"});
  });
  std::thread frame_thread([&] { old_frame_sink(TinyFrame()); });

  auto release_and_join = [&]() {
    {
      std::lock_guard lock(barrier_mutex);
      release_barrier = true;
      barrier_cv.notify_all();
    }
    if (err_thread.joinable()) err_thread.join();
    if (frame_thread.joinable()) frame_thread.join();
  };

  bool paused_ok = false;
  {
    std::unique_lock lock(barrier_mutex);
    paused_ok = barrier_cv.wait_for(lock, std::chrono::milliseconds(2000),
                                    [&] { return paused_count == 2; });
  }

  rig.adapter->SetSinkCallbackHookForTest({});
  bool retarget_ok = false;
  if (paused_ok) {
    if (force_retarget_failure) {
      rig.backend->next_first_frame_ok = false;
    }
    const bool accepted = rig.adapter->SetOutputSize({2560, 1350});
    if (accepted) {
      retarget_ok = WaitFor([&] {
        const auto size = rig.adapter->OutputSize();
        return size.has_value() && size->width == 2560 && size->height == 1350 &&
               rig.backend->log.Count("stop 5120x2700") == 1;
      }, force_retarget_failure ? 60 : 4000);
    }
  }

  // Always unlock before joining so a failed wait/retarget never deadlocks.
  release_and_join();

  if (force_retarget_failure) {
    const bool bounded_fail_ok =
        Check(paused_ok, "forced failure case paused both old callbacks") &&
        Check(!retarget_ok, "forced failure case exercises timeout/failure cleanup path without deadlock");
    rig.adapter->Stop();
    return bounded_fail_ok;
  }

  if (!Check(paused_ok, "both old error and old frame callbacks must pause before delivery commit") ||
      !Check(retarget_ok, "retarget commits new active token before barrier release") ||
      !Check(rig.adapter->LastError().code == capture::CaptureErrorCode::kNone,
             "resumed old error must not fail new active stream") ||
      !Check(received == 0 && rig.adapter->Statistics().ignored_late_frames >= 1,
             "resumed old frame must be counted late and dropped")) {
    rig.adapter->Stop();
    return false;
  }

  capture::ScreenCaptureKitBackendFrameSink new_frame_sink;
  {
    std::lock_guard lock(rig.backend->sinks_mutex);
    new_frame_sink = rig.backend->frame_sinks[1];
  }
  new_frame_sink(TinyFrame());
  const bool ok = Check(received == 1, "new active stream keeps receiving after paused old callbacks finish");
  rig.adapter->Stop();
  return ok;
}

bool TestOldStreamCallbacksPausedAcrossRetargetHandoffCannotCorruptNewStream() {
  return RunPausedOldCallbacksAcrossRetargetHandoffCase(/*force_retarget_failure=*/false) &&
         RunPausedOldCallbacksAcrossRetargetHandoffCase(/*force_retarget_failure=*/true);
}

bool TestStopRejectsErrorsAndFramesDuringAudioTeardownCallbacks() {
  struct AudioHookState {
    std::mutex mutex;
    std::condition_variable cv;
    bool entered = false;
    bool release = false;
  };
  auto hook_state = std::make_shared<AudioHookState>();
  auto cancel_callback_ran = std::make_shared<std::atomic<bool>>(false);
  auto received = std::make_shared<std::atomic<int>>(0);

  Rig rig;
  if (!MakeRig(&rig, true, /*start=*/false)) return false;
  rig.backend->supports_audio = true;
  if (!Check(rig.adapter->Start(rig.display, [received](common::CapturedFrame) { ++(*received); }),
             "start for StopLocked audio teardown test")) {
    return false;
  }

  capture::ScreenCaptureKitBackendFrameSink frame_sink;
  capture::ScreenCaptureKitBackendErrorSink error_sink;
  {
    std::lock_guard lock(rig.backend->sinks_mutex);
    frame_sink = rig.backend->frame_sinks[0];
    error_sink = rig.backend->error_sinks[0];
  }

  rig.adapter->SetAudioCompletionPreEnqueueHookForTest([hook_state] {
    std::unique_lock lock(hook_state->mutex);
    hook_state->entered = true;
    hook_state->cv.notify_all();
    hook_state->cv.wait(lock, [&] { return hook_state->release; });
  });

  rig.adapter->SetAudioEnabledAsync(
      true, [cancel_callback_ran, error_sink, frame_sink](bool active_enabled) {
        if (!active_enabled) {
          cancel_callback_ran->store(true, std::memory_order_release);
          error_sink(capture::CaptureError{
              capture::CaptureErrorCode::kStreamStopped,
              "error fired during StopLocked cancel callback"});
          frame_sink(TinyFrame());
        }
      });

  bool hook_ok = false;
  {
    std::unique_lock lock(hook_state->mutex);
    hook_ok = hook_state->cv.wait_for(lock, std::chrono::milliseconds(2000),
                                      [&] { return hook_state->entered; });
  }

  // Stop() runs while the waiter is still pending; cancel callback runs after
  // request_mutex release and must find DeliveryState already stopped.
  rig.adapter->Stop();

  {
    std::lock_guard lock(hook_state->mutex);
    hook_state->release = true;
    hook_state->cv.notify_all();
  }
  rig.adapter->SetAudioCompletionPreEnqueueHookForTest({});

  const auto last_error = rig.adapter->LastError();
  const auto stats = rig.adapter->Statistics();
  // Explicitly destroy adapter before checking results so audio_control_queue
  // drains while hook_state is also kept alive via shared_ptr on any timeout.
  rig.adapter.reset();

  return Check(hook_ok, "audio configure reached pre-enqueue hook before Stop") &&
         Check(cancel_callback_ran->load(std::memory_order_acquire),
               "StopLocked ran audio cancel callback") &&
         Check(last_error.code == capture::CaptureErrorCode::kNone,
               "normal StopLocked cancel callback must not pollute LastError") &&
         Check(received->load() == 0 && stats.ignored_late_frames >= 1,
               "StopLocked cancel callback must not deliver frames");
}

}  // namespace

int main() {
  const bool ok = TestBackendWithoutSupportKeepsTheNativeStreamAlone() &&
                  TestSwitchIsMakeBeforeBreak() &&
                  TestSameSizeIsIdempotentAndNeverUpscales() &&
                  TestFailedSwitchKeepsTheRunningStream() &&
                  TestNotRunningRefusesAndStopCancelsAQueuedSwitch() &&
                  TestStopDoesNotWaitForASlowRetarget() &&
                  TestARequestBeforeStartIsAppliedWhenTheCaptureStarts() &&
                  TestAStoppedCapturesRequestIsNotCarriedIntoTheNextOne() &&
                  TestAStaleStreamNeverFeedsTheNextSession() &&
                  TestAFormatTheBackendCanDeliverReachesEveryStream() &&
                  TestABackendWithoutTheFormatKeepsDeliveringBgra() &&
                  TestTheDefaultIsBgraAndARunningStreamKeepsItsFormat() &&
                  TestCgDisplayStreamLifecycleTeardownAndReentrancy() &&
                  TestRetargetPreviousStreamStopErrorDoesNotKillNewStream() &&
                  TestRetargetWarmupFailureErrorDoesNotKillHealthyStream() &&
                  TestActiveStreamStopErrorStillFailsAfterRetarget() &&
                  TestRetargetCandidateErrorAfterFirstFrameBeforeHandoffKeepsOldStream() &&
                  TestOldStreamCallbacksPausedAcrossRetargetHandoffCannotCorruptNewStream() &&
                  TestStopRejectsErrorsAndFramesDuringAudioTeardownCallbacks();
  if (ok) std::cout << "macos output-size capture counterfactuals passed\n";
  return ok ? 0 : 1;
}
