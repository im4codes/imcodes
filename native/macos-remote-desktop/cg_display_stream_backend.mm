#include "cg_display_stream_backend.h"

#import <CoreGraphics/CoreGraphics.h>
#import <CoreVideo/CoreVideo.h>
#import <dispatch/dispatch.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstring>
#include <memory>
#include <mutex>
#include <vector>

// CGDisplayStream is deprecated in favour of ScreenCaptureKit. Silenced only in
// this file and only because ScreenCaptureKit cannot serve the login window on
// the releases this backend exists for; using the replacement here would mean
// having no login-window capture at all below 14.4.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"

namespace imcodes::remote_desktop::macos {
namespace {

namespace common = imcodes::remote_desktop::common;

/** Owns one IOSurface-backed frame for as long as the frame is alive. */
class SurfaceStorage final : public common::FrameStorage {
 public:
  SurfaceStorage(std::unique_ptr<std::byte[]> bytes, std::size_t size)
      : bytes_(std::move(bytes)), size_(size) {}

  [[nodiscard]] const std::byte* data() const noexcept override {
    return bytes_.get();
  }
  [[nodiscard]] std::size_t size() const noexcept override { return size_; }

 private:
  std::unique_ptr<std::byte[]> bytes_;
  std::size_t size_;
};

[[nodiscard]] std::int64_t NowMicroseconds() {
  return std::chrono::duration_cast<std::chrono::microseconds>(
             std::chrono::steady_clock::now().time_since_epoch())
      .count();
}

/**
 * Copies a two-plane 4:2:0 (420v) surface into one owned buffer: the luma plane
 * followed by the interleaved Cb/Cr plane, each with its own stride preserved.
 * The surface is already locked by the caller.
 */
[[nodiscard]] bool CopyNv12Planes(IOSurfaceRef surface, common::CapturedFrame* out) {
  if (IOSurfaceGetPlaneCount(surface) != 2) return false;
  const std::size_t width = IOSurfaceGetWidthOfPlane(surface, 0);
  const std::size_t height = IOSurfaceGetHeightOfPlane(surface, 0);
  const std::size_t luma_stride = IOSurfaceGetBytesPerRowOfPlane(surface, 0);
  const std::size_t chroma_height = IOSurfaceGetHeightOfPlane(surface, 1);
  const std::size_t chroma_stride = IOSurfaceGetBytesPerRowOfPlane(surface, 1);
  const auto* luma = static_cast<const std::byte*>(IOSurfaceGetBaseAddressOfPlane(surface, 0));
  const auto* chroma = static_cast<const std::byte*>(IOSurfaceGetBaseAddressOfPlane(surface, 1));
  if (luma == nullptr || chroma == nullptr || width == 0 || height == 0 ||
      (width & 1U) != 0 || (height & 1U) != 0 || luma_stride < width ||
      chroma_stride < width || chroma_height != height / 2) {
    return false;
  }
  const std::size_t luma_bytes = luma_stride * height;
  const std::size_t chroma_bytes = chroma_stride * chroma_height;
  std::unique_ptr<std::byte[]> bytes(new std::byte[luma_bytes + chroma_bytes]);
  std::memcpy(bytes.get(), luma, luma_bytes);
  std::memcpy(bytes.get() + luma_bytes, chroma, chroma_bytes);
  out->encoded_pixels = common::PixelSize{static_cast<std::uint32_t>(width),
                                          static_cast<std::uint32_t>(height)};
  out->pixel_format = common::PixelFormat::kNv12;
  out->row_bytes = static_cast<std::uint32_t>(luma_stride);
  out->uv_offset = static_cast<std::uint32_t>(luma_bytes);
  out->uv_row_bytes = static_cast<std::uint32_t>(chroma_stride);
  out->capture_time_us = NowMicroseconds();
  out->storage = std::make_shared<SurfaceStorage>(std::move(bytes), luma_bytes + chroma_bytes);
  return true;
}

/**
 * Copies one IOSurface into an owned buffer.
 *
 * A copy rather than a retained surface on purpose: CGDisplayStream recycles
 * its surface pool aggressively, and a consumer that held the surface past the
 * handler would be reading frames that the compositor had already overwritten.
 * The row stride is preserved so the encoder sees the same geometry the SCK
 * path produces.
 */
[[nodiscard]] bool CopySurface(IOSurfaceRef surface, common::PixelFormat format,
                               common::CapturedFrame* out) {
  if (surface == nullptr || out == nullptr) return false;
  if (IOSurfaceLock(surface, kIOSurfaceLockReadOnly, nullptr) != kIOReturnSuccess) {
    return false;
  }
  if (format == common::PixelFormat::kNv12) {
    const bool copied = CopyNv12Planes(surface, out);
    (void)IOSurfaceUnlock(surface, kIOSurfaceLockReadOnly, nullptr);
    return copied;
  }
  const std::size_t width = IOSurfaceGetWidth(surface);
  const std::size_t height = IOSurfaceGetHeight(surface);
  const std::size_t row_bytes = IOSurfaceGetBytesPerRow(surface);
  const auto* base = static_cast<const std::byte*>(IOSurfaceGetBaseAddress(surface));
  bool copied = false;
  if (base != nullptr && width > 0 && height > 0 && row_bytes > 0) {
    // Uninitialised on purpose: every byte is overwritten by the copy below,
    // and zero-filling a native 5K frame first (~52 MB) cost a measurable part
    // of the frame budget on the capture thread.
    const std::size_t byte_count = row_bytes * height;
    // `new std::byte[n]` default-initialises: no zero fill.
    std::unique_ptr<std::byte[]> bytes(new std::byte[byte_count]);
    std::memcpy(bytes.get(), base, byte_count);
    out->encoded_pixels = common::PixelSize{static_cast<std::uint32_t>(width),
                                            static_cast<std::uint32_t>(height)};
    out->pixel_format = common::PixelFormat::kBgra8888;
    out->row_bytes = static_cast<std::uint32_t>(row_bytes);
    out->capture_time_us = NowMicroseconds();
    out->storage = std::make_shared<SurfaceStorage>(std::move(bytes), byte_count);
    copied = true;
  }
  (void)IOSurfaceUnlock(surface, kIOSurfaceLockReadOnly, nullptr);
  return copied;
}

static constexpr std::int64_t kRepeatIntervalUs = 500'000;
static const int kCgDisplayStreamQueueKey = 0;

struct CgDisplayStreamCallbackState {
  template <typename Fn>
  static void RunNoThrow(Fn&& fn) noexcept {
    // In ObjC++ with -fobjc-exceptions -fno-cxx-exceptions, Clang enables ObjC
    // exception macros while C++ try/catch is disabled; gate on __cpp_exceptions.
#if defined(__cpp_exceptions)
    try {
      fn();
    } catch (...) {
    }
#else
    fn();
#endif
  }

  struct PendingDecrementGuard {
    std::atomic<std::uint32_t>& pending;
    ~PendingDecrementGuard() noexcept {
      pending.fetch_sub(1, std::memory_order_relaxed);
    }
  };

  CgDisplayStreamCallbackState(std::uint32_t max_pending_frames,
                               common::PixelFormat format,
                               ScreenCaptureKitBackendFrameSink frame_sink,
                               ScreenCaptureKitBackendErrorSink error_sink)
      : max_pending_(max_pending_frames),
        pixel_format_(format),
        frame_sink_(std::move(frame_sink)),
        error_sink_(std::move(error_sink)) {}

  void MarkStoppedAndClearSinks() noexcept {
    stopped_.store(true, std::memory_order_release);
    started_.store(false, std::memory_order_release);
    {
      std::lock_guard lock(sink_mutex_);
      frame_sink_ = {};
      error_sink_ = {};
    }
    {
      std::lock_guard lock(frame_mutex_);
      failed_ = true;
    }
    first_frame_.notify_all();
  }

  void RepeatLastFrame() noexcept {
    RunNoThrow([&] {
      if (stopped_.load(std::memory_order_acquire) ||
          !started_.load(std::memory_order_acquire) ||
          last_frame_.storage == nullptr) {
        return;
      }
      const std::int64_t now = NowMicroseconds();
      if (now - last_delivery_us_ < kRepeatIntervalUs) return;
      if (pending_.load(std::memory_order_relaxed) >= max_pending_) return;
      common::CapturedFrame frame = last_frame_;  // shares the immutable storage
      frame.capture_time_us = now;
      // Nothing changed on screen: say so, so the encoder can tell that the
      // picture has settled.
      frame.repeated_unchanged = true;
      last_delivery_us_ = now;
      DeliverFrame(std::move(frame));
    });
  }

  void HandleFrame(CGDisplayStreamFrameStatus status,
                   IOSurfaceRef surface) noexcept {
    RunNoThrow([&] {
      if (stopped_.load(std::memory_order_acquire)) return;
      if (status == kCGDisplayStreamFrameStatusStopped) return;
      if (status == kCGDisplayStreamFrameStatusFrameBlank
          || status == kCGDisplayStreamFrameStatusFrameIdle) {
        // Not an error and not a frame: the screen simply did not change. The
        // repeat timer keeps the stream alive.
        return;
      }
      if (surface == nullptr) {
        Fail("cgdisplaystream_null_surface");
        return;
      }
      // Backpressure: the same bound the SCK path uses. Dropping here is
      // deliberate -- queueing without a bound turns a slow encoder into
      // unbounded memory growth on a machine nobody is logged into.
      if (pending_.load(std::memory_order_relaxed) >= max_pending_) return;

      common::CapturedFrame frame;
      if (!CopySurface(surface, pixel_format_, &frame) || !frame.IsValid()) {
        Fail("cgdisplaystream_unreadable_surface");
        return;
      }
      if (stopped_.load(std::memory_order_acquire)) return;
      {
        std::lock_guard lock(frame_mutex_);
        saw_frame_ = true;
      }
      first_frame_.notify_all();
      last_frame_ = frame;
      last_delivery_us_ = frame.capture_time_us;
      DeliverFrame(std::move(frame));
    });
  }

  void HandleSeedFrameForTest(common::CapturedFrame frame) noexcept {
    RunNoThrow([&] {
      if (stopped_.load(std::memory_order_acquire)) return;
      last_frame_ = frame;
      last_delivery_us_ = frame.capture_time_us;
      DeliverFrame(std::move(frame));
    });
  }

  void DeliverFrame(common::CapturedFrame frame) noexcept {
    RunNoThrow([&] {
      if (stopped_.load(std::memory_order_acquire)) return;
      ScreenCaptureKitBackendFrameSink sink;
      {
        std::lock_guard lock(sink_mutex_);
        if (stopped_.load(std::memory_order_acquire) || !frame_sink_) return;
        sink = frame_sink_;
      }
      pending_.fetch_add(1, std::memory_order_relaxed);
      PendingDecrementGuard guard{pending_};
      sink(std::move(frame));
    });
  }

  void Fail(const char* code) noexcept {
    RunNoThrow([&] {
      {
        std::lock_guard lock(frame_mutex_);
        failed_ = true;
      }
      first_frame_.notify_all();
      if (stopped_.load(std::memory_order_acquire)) return;
      ScreenCaptureKitBackendErrorSink sink;
      {
        std::lock_guard lock(sink_mutex_);
        if (stopped_.load(std::memory_order_acquire) || !error_sink_) return;
        sink = error_sink_;
      }
      CaptureError error;
      error.code = CaptureErrorCode::kInvalidFrame;
      error.detail = code != nullptr ? code : "";
      sink(std::move(error));
    });
  }

  std::uint32_t max_pending_ = 2;
  common::PixelFormat pixel_format_ = common::PixelFormat::kBgra8888;
  std::mutex sink_mutex_;
  ScreenCaptureKitBackendFrameSink frame_sink_;
  ScreenCaptureKitBackendErrorSink error_sink_;
  std::atomic<bool> started_{false};
  std::atomic<bool> stopped_{false};
  std::atomic<std::uint32_t> pending_{0};
  std::mutex frame_mutex_;
  std::condition_variable first_frame_;
  bool saw_frame_ = false;
  bool failed_ = false;
  // Owned by the serial queue: touched only from HandleFrame, RepeatLastFrame, or queue drain.
  common::CapturedFrame last_frame_;
  std::int64_t last_delivery_us_ = 0;
};

class CgDisplayStreamHandle final : public ScreenCaptureKitBackendStream {
 public:
  CgDisplayStreamHandle(CGDirectDisplayID display,
                        const ScreenCaptureKitStreamConfiguration& configuration,
                        ScreenCaptureKitBackendFrameSink frame_sink,
                        ScreenCaptureKitBackendErrorSink error_sink)
      : display_(display),
        state_(std::make_shared<CgDisplayStreamCallbackState>(
            configuration.max_pending_frames,
            configuration.pixel_format,
            std::move(frame_sink),
            std::move(error_sink))) {
    queue_ = dispatch_queue_create("to.aidesk.remote-desktop.cgdisplaystream",
                                   DISPATCH_QUEUE_SERIAL);
    if (queue_ != nullptr) {
      dispatch_queue_set_specific(queue_, &kCgDisplayStreamQueueKey, state_.get(), nullptr);
    }
  }

  ~CgDisplayStreamHandle() override {
    // Bounded teardown even on destruction: a stream left running would keep
    // delivering into a sink whose owner is gone.
    Stop(kDestructorStopTimeoutMs);
    // No dispatch_release: this file is compiled with ARC, which owns dispatch
    // objects. An explicit release here is both a compile error and, if it were
    // allowed, an over-release.
  }

  [[nodiscard]] bool Create(const ScreenCaptureKitStreamConfiguration& config,
                            std::string* error) {
    if (queue_ == nullptr) {
      if (error != nullptr) *error = "cgdisplaystream_queue_unavailable";
      return false;
    }
    const std::size_t width = config.encoded_pixels.width;
    const std::size_t height = config.encoded_pixels.height;
    if (width == 0 || height == 0) {
      if (error != nullptr) *error = "cgdisplaystream_invalid_geometry";
      return false;
    }

    // The login window draws its own cursor; compositing a second one would be
    // a visible artifact rather than a feature.
    const bool nv12 = config.pixel_format == common::PixelFormat::kNv12;
    // Keys/values: the last pair, the YCbCr matrix, is only for YUV output. It
    // is stated explicitly (BT.709, which is what libyuv's I420 conversions and
    // the colour space declared downstream use) rather than left to the
    // compositor's default. 709 because that is what a viewer assumes for an HD
    // picture when nothing says otherwise.
    const void* keys[] = {kCGDisplayStreamShowCursor,
                          kCGDisplayStreamMinimumFrameTime,
                          kCGDisplayStreamYCbCrMatrix};
    const double minimum_frame_time =
        config.frame_rate > 0 ? 1.0 / static_cast<double>(config.frame_rate) : 0.0;
    CFNumberRef frame_time = CFNumberCreate(kCFAllocatorDefault,
                                            kCFNumberDoubleType,
                                            &minimum_frame_time);
    const void* values[] = {config.show_cursor ? kCFBooleanTrue : kCFBooleanFalse,
                            frame_time,
                            kCGDisplayStreamYCbCrMatrix_ITU_R_709_2};
    CFDictionaryRef properties =
        CFDictionaryCreate(kCFAllocatorDefault, keys, values, nv12 ? 3 : 2,
                           &kCFTypeDictionaryKeyCallBacks,
                           &kCFTypeDictionaryValueCallBacks);
    if (frame_time != nullptr) CFRelease(frame_time);

    std::shared_ptr<CgDisplayStreamCallbackState> state = state_;
    stream_ = CGDisplayStreamCreateWithDispatchQueue(
        display_, width, height,
        nv12 ? kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
             : kCVPixelFormatType_32BGRA,
        properties, queue_,
        ^(CGDisplayStreamFrameStatus status, uint64_t /*display_time*/,
          IOSurfaceRef surface, CGDisplayStreamUpdateRef /*update*/) {
          CgDisplayStreamCallbackState::RunNoThrow([&] {
            state->HandleFrame(status, surface);
          });
        });
    if (properties != nullptr) CFRelease(properties);
    if (stream_ == nullptr) {
      if (error != nullptr) *error = "cgdisplaystream_create_failed";
      return false;
    }
    return true;
  }

  bool Start(std::uint32_t timeout_ms, std::string* error) override {
    (void)timeout_ms;
    if (stream_ == nullptr || state_->stopped_.load(std::memory_order_acquire)) {
      if (error != nullptr) *error = "cgdisplaystream_not_created";
      return false;
    }
    if (CGDisplayStreamStart(stream_) != kCGErrorSuccess) {
      if (error != nullptr) *error = "cgdisplaystream_start_failed";
      return false;
    }
    stream_started_ = true;
    state_->started_.store(true, std::memory_order_release);
    StartRepeatTimer();
    return true;
  }

  bool WaitForFirstFrame(std::uint32_t timeout_ms, std::string* error) override {
    std::unique_lock lock(state_->frame_mutex_);
    const bool arrived = state_->first_frame_.wait_for(
        lock, std::chrono::milliseconds(timeout_ms),
        [&] { return state_->saw_frame_ || state_->failed_; });
    if (!arrived || state_->failed_) {
      if (error != nullptr) *error = "cgdisplaystream_no_first_frame";
      return false;
    }
    return true;
  }

  void Stop(std::uint32_t timeout_ms) noexcept override {
    state_->MarkStoppedAndClearSinks();
    if (repeat_timer_ != nullptr) {
      dispatch_source_cancel(repeat_timer_);
      repeat_timer_ = nullptr;
    }
    if (stream_ != nullptr) {
      if (stream_started_) {
        (void)CGDisplayStreamStop(stream_);
        stream_started_ = false;
      }
    }
    // Always drain `queue_` on first stop (even if not started or stream is null)
    // unless already running on `queue_` (prevents re-entrant semaphore self-deadlock).
    if (queue_ != nullptr && !queue_drained_) {
      std::shared_ptr<CgDisplayStreamCallbackState> state = state_;
      if (dispatch_get_specific(&kCgDisplayStreamQueueKey) == state.get()) {
        state->last_frame_ = {};
        queue_drained_ = true;
      } else {
        dispatch_semaphore_t drained = dispatch_semaphore_create(0);
        dispatch_async(queue_, ^{
          CgDisplayStreamCallbackState::RunNoThrow([&] {
            state->last_frame_ = {};
          });
          dispatch_semaphore_signal(drained);
        });
        const long wait_result = dispatch_semaphore_wait(
            drained, dispatch_time(DISPATCH_TIME_NOW,
                                   static_cast<int64_t>(timeout_ms) * NSEC_PER_MSEC));
        if (wait_result == 0) {
          queue_drained_ = true;
        }
        // `drained` is ARC-managed; it is released when this scope ends.
      }
    }
    if (stream_ != nullptr) {
      CFRelease(stream_);
      stream_ = nullptr;
    }
  }

  void EnableLifecycleTestTimer(
      std::function<void(common::CapturedFrame)>* deliver_seed_frame_out,
      std::function<void()>* trigger_repeat_out,
      std::function<void(const char*)>* trigger_error_out) {
    state_->started_.store(true, std::memory_order_release);
    StartRepeatTimer();
    std::shared_ptr<CgDisplayStreamCallbackState> state = state_;
    dispatch_queue_t queue = queue_;
    if (deliver_seed_frame_out != nullptr) {
      *deliver_seed_frame_out = [state, queue](common::CapturedFrame frame) {
        if (queue == nullptr) return;
        dispatch_async(queue, ^{
          state->HandleSeedFrameForTest(std::move(frame));
        });
      };
    }
    if (trigger_repeat_out != nullptr) {
      *trigger_repeat_out = [state, queue]() {
        if (queue == nullptr) return;
        dispatch_async(queue, ^{
          CgDisplayStreamCallbackState::RunNoThrow([&] {
            state->last_delivery_us_ = 0;
            state->RepeatLastFrame();
          });
        });
      };
    }
    if (trigger_error_out != nullptr) {
      *trigger_error_out = [state, queue](const char* code) {
        if (queue == nullptr) return;
        dispatch_async(queue, ^{
          state->Fail(code);
        });
      };
    }
  }

 private:
  static constexpr std::uint32_t kDestructorStopTimeoutMs = 2'000;

  void StartRepeatTimer() {
    if (queue_ == nullptr || repeat_timer_ != nullptr ||
        state_->stopped_.load(std::memory_order_acquire)) {
      return;
    }
    repeat_timer_ = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, queue_);
    if (repeat_timer_ == nullptr) return;
    dispatch_source_set_timer(
        repeat_timer_,
        dispatch_time(DISPATCH_TIME_NOW, kRepeatIntervalUs * NSEC_PER_USEC),
        kRepeatIntervalUs * NSEC_PER_USEC, 50 * NSEC_PER_MSEC);
    std::shared_ptr<CgDisplayStreamCallbackState> state = state_;
    dispatch_source_set_event_handler(repeat_timer_, ^{
      CgDisplayStreamCallbackState::RunNoThrow([&] {
        state->RepeatLastFrame();
      });
    });
    dispatch_resume(repeat_timer_);
  }

  CGDirectDisplayID display_ = 0;
  std::shared_ptr<CgDisplayStreamCallbackState> state_;
  dispatch_queue_t queue_ = nullptr;
  CGDisplayStreamRef stream_ = nullptr;
  bool stream_started_ = false;
  bool queue_drained_ = false;
  dispatch_source_t repeat_timer_ = nullptr;
};

class CgDisplayStreamBackend final : public ScreenCaptureKitBackend {
 public:
  // CGDisplayStreamCreate takes the output width and height, and WindowServer
  // scales to it on the GPU: a stream can deliver frames already the size the
  // encoder will use, instead of a native-size frame the worker would have to
  // copy and resample on the CPU.
  bool SupportsOutputSize() const noexcept override { return true; }

  // 420v: the compositor converts on the GPU, so the capture hands over 1.5
  // bytes per pixel instead of 4 and an encoder that wants YUV needs no BGRA
  // conversion.
  bool SupportsPixelFormat(common::PixelFormat format) const noexcept override {
    return format == common::PixelFormat::kBgra8888 ||
           format == common::PixelFormat::kNv12;
  }

  common::ReadinessState ProbeReadiness() noexcept override {
    // Preflight, never request: a backend that triggered a TCC prompt at the
    // login window would prompt where nobody can answer it.
    return CGPreflightScreenCaptureAccess() ? common::ReadinessState::kReady
                                            : common::ReadinessState::kUnavailable;
  }

  bool EnumerateDisplays(std::uint32_t timeout_ms,
                         std::uint32_t max_displays,
                         std::vector<ScreenCaptureKitBackendDisplay>* displays,
                         CaptureError* error) override {
    (void)timeout_ms;
    if (displays == nullptr || max_displays == 0) {
      if (error != nullptr) {
        error->code = CaptureErrorCode::kEnumerationFailed;
        error->detail = "cgdisplaystream_invalid_enumeration_request";
      }
      return false;
    }
    EnsureWindowServerConnection();
    std::vector<CGDirectDisplayID> ids(max_displays);
    std::uint32_t count = 0;
    if (CGGetActiveDisplayList(max_displays, ids.data(), &count) != kCGErrorSuccess) {
      if (error != nullptr) {
        error->code = CaptureErrorCode::kEnumerationFailed;
        error->detail = "cgdisplaystream_enumeration_failed";
      }
      return false;
    }
    for (std::uint32_t index = 0; index < count; ++index) {
      const CGDirectDisplayID id = ids[index];
      ScreenCaptureKitBackendDisplay display;
      display.native_display_id = static_cast<std::uint32_t>(id);
      // Encoded pixels come from the display mode, not the logical bounds:
      // on a Retina panel those differ, and encoding at the logical size would
      // send a half-resolution image.
      CGDisplayModeRef mode = CGDisplayCopyDisplayMode(id);
      const std::size_t pixel_width =
          mode != nullptr ? CGDisplayModeGetPixelWidth(mode) : CGDisplayPixelsWide(id);
      const std::size_t pixel_height =
          mode != nullptr ? CGDisplayModeGetPixelHeight(mode) : CGDisplayPixelsHigh(id);
      if (mode != nullptr) CGDisplayModeRelease(mode);
      const CGRect bounds = CGDisplayBounds(id);
      display.encoded_pixels = common::PixelSize{
          static_cast<std::uint32_t>(pixel_width),
          static_cast<std::uint32_t>(pixel_height)};
      // LogicalRect is in points, which are genuinely fractional on a scaled
      // display; truncating to integers here would misplace input near an edge.
      display.logical_input_bounds = common::LogicalRect{
          static_cast<double>(bounds.origin.x),
          static_cast<double>(bounds.origin.y),
          static_cast<double>(bounds.size.width),
          static_cast<double>(bounds.size.height)};
      display.scale = bounds.size.width > 0
          ? static_cast<double>(pixel_width) / bounds.size.width
          : 1.0;
      display.cursor_supported = false;
      displays->push_back(display);
    }
    return !displays->empty();
  }

  std::unique_ptr<ScreenCaptureKitBackendStream> CreateStream(
      const ScreenCaptureKitStreamConfiguration& configuration,
      ScreenCaptureKitBackendFrameSink frame_sink,
      ScreenCaptureKitBackendErrorSink error_sink,
      CaptureError* error) override {
    auto handle = std::make_unique<CgDisplayStreamHandle>(
        static_cast<CGDirectDisplayID>(configuration.native_display_id),
        configuration, std::move(frame_sink), std::move(error_sink));
    std::string message;
    if (!handle->Create(configuration, &message)) {
      if (error != nullptr) {
        error->code = CaptureErrorCode::kStreamStartFailed;
        error->detail = message;
      }
      // Returning null rather than a half-built handle: a partially created
      // stream is a failure, not a degraded success.
      return nullptr;
    }
    return handle;
  }
};

}  // namespace

std::unique_ptr<ScreenCaptureKitBackend> CreateCgDisplayStreamBackend() {
  std::uint32_t count = 0;
  if (CGGetActiveDisplayList(0, nullptr, &count) != kCGErrorSuccess || count == 0) {
    // No usable display. Refusing here means a caller cannot mistake
    // "constructed" for "able to capture".
    return nullptr;
  }
  return std::make_unique<CgDisplayStreamBackend>();
}

std::unique_ptr<ScreenCaptureKitBackendStream>
CreateCgDisplayStreamLifecycleTestStream(
    ScreenCaptureKitBackendFrameSink frame_sink,
    ScreenCaptureKitBackendErrorSink error_sink,
    std::function<void(common::CapturedFrame)>* deliver_seed_frame_out,
    std::function<void()>* trigger_repeat_out,
    std::function<void(const char*)>* trigger_error_out) {
  ScreenCaptureKitStreamConfiguration config;
  auto handle = std::make_unique<CgDisplayStreamHandle>(
      0, config, std::move(frame_sink), std::move(error_sink));
  handle->EnableLifecycleTestTimer(
      deliver_seed_frame_out, trigger_repeat_out, trigger_error_out);
  return handle;
}

}  // namespace imcodes::remote_desktop::macos

#pragma clang diagnostic pop
