#import <CoreVideo/CoreVideo.h>
#import <Foundation/Foundation.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <iostream>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "video_toolbox_h264_encoder.h"

namespace encoder = imcodes::remote_desktop::macos;
namespace common = imcodes::remote_desktop::common;

namespace {

bool Check(bool condition, const char* message) {
  if (!condition) {
    std::cerr << message << '\n';
  }
  return condition;
}

class Bytes final : public common::FrameStorage {
 public:
  Bytes(std::uint32_t row_bytes, std::uint32_t height)
      : bytes_(static_cast<std::size_t>(row_bytes) * height, std::byte{0xee}) {
    for (std::uint32_t row = 0; row < height; ++row) {
      const std::size_t offset = static_cast<std::size_t>(row) * row_bytes;
      for (std::uint32_t index = 0; index < row_bytes; ++index) {
        bytes_[offset + index] =
            std::byte{static_cast<unsigned char>((row * 32 + index) & 0xff)};
      }
    }
  }

  const std::byte* data() const noexcept override { return bytes_.data(); }
  std::size_t size() const noexcept override { return bytes_.size(); }

 private:
  std::vector<std::byte> bytes_;
};

common::CapturedFrame Frame(std::uint32_t width = 4,
                            std::uint32_t height = 4,
                            std::uint32_t row_bytes = 24,
                            std::int64_t timestamp = 10) {
  return common::CapturedFrame{
      .encoded_pixels = {width, height},
      .pixel_format = common::PixelFormat::kBgra8888,
      .row_bytes = row_bytes,
      .capture_time_us = timestamp,
      .color_primaries = common::ColorPrimaries::kDisplayP3,
      .storage = std::make_shared<Bytes>(row_bytes, height),
  };
}

common::EncoderConfiguration Configuration(std::uint32_t width = 4,
                                           std::uint32_t height = 4) {
  return common::EncoderConfiguration{
      .encoded_pixels = {width, height},
      .frame_rate = 30,
      .bitrate_bps = 3'000'000,
      .profile = common::H264Profile::kConstrainedBaseline,
  };
}

common::H264AccessUnit AccessUnit(std::int64_t timestamp, bool keyframe) {
  return common::H264AccessUnit{
      .bytes = {std::byte{0}, std::byte{0}, std::byte{0}, std::byte{1},
                std::byte{0x65}},
      .presentation_time_us = timestamp,
      .profile = common::H264Profile::kConstrainedBaseline,
      .keyframe = keyframe,
  };
}

class FakeBackend final : public encoder::VideoToolboxEncoderBackend {
 public:
  struct Pending {
    std::uint64_t id;
    std::int64_t timestamp;
    bool keyframe;
    std::uint32_t row_bytes;
  };

  bool hardware_available = true;
  bool software_available = true;
  bool hardware_configure_succeeds = true;
  bool software_configure_succeeds = true;
  bool accept_encode = true;
  bool stopped = false;
  std::vector<encoder::VideoToolboxEncoderKind> configured_kinds;
  std::vector<common::EncoderConfiguration> configurations;
  std::vector<Pending> pending;
  encoder::VideoToolboxBackendOutputSink output_sink;
  encoder::VideoToolboxBackendErrorSink error_sink;

  bool HardwareEncoderAvailable() noexcept override {
    return hardware_available;
  }

  bool AppleSoftwareEncoderAvailable() noexcept override {
    return software_available;
  }

  bool Configure(const common::EncoderConfiguration& configuration,
                 encoder::VideoToolboxEncoderKind kind,
                 encoder::VideoToolboxBackendOutputSink next_output_sink,
                 encoder::VideoToolboxBackendErrorSink next_error_sink,
                 const encoder::VideoToolboxEncoderLimits& limits,
                 encoder::VideoToolboxEncoderError* error) override {
    (void)limits;
    configured_kinds.push_back(kind);
    configurations.push_back(configuration);
    const bool succeeds = kind == encoder::VideoToolboxEncoderKind::kHardware
                              ? hardware_configure_succeeds
                              : software_configure_succeeds;
    if (!succeeds) {
      *error = {encoder::VideoToolboxEncoderErrorCode::kEncoderCreationFailed,
                "fake configure failure"};
      return false;
    }
    stopped = false;
    output_sink = std::move(next_output_sink);
    error_sink = std::move(next_error_sink);
    return true;
  }

  bool Encode(std::uint64_t submission_id,
              const common::CapturedFrame& frame,
              bool request_keyframe,
              encoder::VideoToolboxEncoderError* error) override {
    if (!accept_encode) {
      *error = {encoder::VideoToolboxEncoderErrorCode::kEncodeFailed,
                "fake encode rejection"};
      return false;
    }
    pending.push_back({submission_id, frame.capture_time_us, request_keyframe,
                       frame.row_bytes});
    return true;
  }

  void Stop() noexcept override { stopped = true; }

  void CompleteFirst() {
    Pending item = pending.front();
    pending.erase(pending.begin());
    output_sink(item.id, AccessUnit(item.timestamp, item.keyframe));
  }

  void FailFirst() {
    Pending item = pending.front();
    pending.erase(pending.begin());
    error_sink(item.id, {encoder::VideoToolboxEncoderErrorCode::kEncodeFailed,
                         "fake asynchronous failure"});
  }
};

bool TestPaddedBgraCopyHonorsBothStrides() {
  const common::CapturedFrame frame = Frame(4, 3, 24);
  std::vector<std::byte> destination(32 * 3, std::byte{0xaa});
  std::uint64_t copied = 0;
  encoder::VideoToolboxEncoderError error;
  if (!Check(encoder::video_toolbox_detail::CopyBgraFrameRows(
                 frame, destination.data(), 32, destination.size(), &copied,
                 &error),
             "padded BGRA copy should succeed") ||
      !Check(
          copied == 32U * 3U,
          "copy count must include bytes actually written including padding")) {
    return false;
  }
  const std::byte* source = frame.storage->data();
  for (std::size_t row = 0; row < 3; ++row) {
    for (std::size_t index = 0; index < 16; ++index) {
      if (!Check(destination[row * 32 + index] == source[row * 24 + index],
                 "copy must honor the explicit source stride")) {
        return false;
      }
    }
    for (std::size_t index = 16; index < 32; ++index) {
      if (!Check(destination[row * 32 + index] == std::byte{0},
                 "destination padding must be zeroed")) {
        return false;
      }
    }
  }

  error = {};
  return Check(
      !encoder::video_toolbox_detail::CopyBgraFrameRows(
          frame, destination.data(), 15, destination.size(), nullptr, &error) &&
          error.code == encoder::VideoToolboxEncoderErrorCode::
                            kPixelBufferAllocationFailed,
      "undersized destination stride must fail closed");
}

bool TestBoundedAvccToAnnexBContract() {
  const std::vector<std::vector<std::byte>> parameter_sets = {
      {std::byte{0x67}, std::byte{0x42}},
      {std::byte{0x68}, std::byte{0xce}},
  };
  const std::vector<std::byte> avcc = {
      std::byte{0},    std::byte{0},    std::byte{0},    std::byte{3},
      std::byte{0x65}, std::byte{0x11}, std::byte{0x22}, std::byte{0},
      std::byte{0},    std::byte{0},    std::byte{2},    std::byte{0x06},
      std::byte{0x33},
  };
  std::vector<std::byte> annex_b;
  encoder::VideoToolboxEncoderError error;
  if (!Check(encoder::video_toolbox_detail::ConvertAvccPayloadToAnnexB(
                 parameter_sets, avcc, 4, 64, &annex_b, &error),
             "bounded AVCC payload should convert to Annex-B")) {
    return false;
  }
  const std::vector<std::byte> expected = {
      std::byte{0},    std::byte{0},    std::byte{0},    std::byte{1},
      std::byte{0x67}, std::byte{0x42}, std::byte{0},    std::byte{0},
      std::byte{0},    std::byte{1},    std::byte{0x68}, std::byte{0xce},
      std::byte{0},    std::byte{0},    std::byte{0},    std::byte{1},
      std::byte{0x65}, std::byte{0x11}, std::byte{0x22}, std::byte{0},
      std::byte{0},    std::byte{0},    std::byte{1},    std::byte{0x06},
      std::byte{0x33},
  };
  if (!Check(annex_b == expected, "keyframe parameter sets and VCL NALs must "
                                  "share one Annex-B access unit")) {
    return false;
  }

  const std::vector<std::byte> truncated = {
      std::byte{0}, std::byte{0}, std::byte{0}, std::byte{4}, std::byte{0x65},
  };
  error = {};
  return Check(
      !encoder::video_toolbox_detail::ConvertAvccPayloadToAnnexB(
          {}, truncated, 4, 64, &annex_b, &error) &&
          annex_b.empty() &&
          error.code ==
              encoder::VideoToolboxEncoderErrorCode::kMalformedAccessUnit,
      "truncated AVCC must fail without partial Annex-B output");
}

bool TestHardwarePreferenceKeyframesAndQueueBound() {
  auto backend = std::make_unique<FakeBackend>();
  FakeBackend* fake = backend.get();
  encoder::VideoToolboxH264Encoder adapter(std::move(backend), {},
                                           {.max_pending_frames = 2,
                                            .max_dimension = 8'192,
                                            .max_input_bytes = 1024,
                                            .max_copy_bytes_per_frame = 2048,
                                            .max_access_unit_bytes = 1024});
  std::vector<common::H264AccessUnit> output;
  if (!Check(adapter.ProbeReadiness() == common::ReadinessState::kReady,
             "hardware availability should make the adapter ready") ||
      !Check(adapter.Configure(Configuration(),
                               [&](common::H264AccessUnit unit) {
                                 output.push_back(std::move(unit));
                               }),
             "hardware configuration should succeed") ||
      !Check(adapter.ActiveEncoderKind() ==
                     encoder::VideoToolboxEncoderKind::kHardware &&
                 fake->configured_kinds.size() == 1 &&
                 fake->configured_kinds[0] ==
                     encoder::VideoToolboxEncoderKind::kHardware,
             "hardware must be preferred before any software path")) {
    return false;
  }

  if (!Check(adapter.Encode(Frame(4, 4, 24, 11), false),
             "first padded frame should be accepted") ||
      !Check(adapter.Encode(Frame(4, 4, 28, 12), false),
             "second padded frame should be accepted") ||
      !Check(!adapter.Encode(Frame(4, 4, 32, 13), false),
             "third pending frame must be dropped at the queue bound") ||
      !Check(fake->pending.size() == 2 && fake->pending[0].keyframe &&
                 !fake->pending[1].keyframe && fake->pending[0].row_bytes == 24,
             "first configure must force exactly the next keyframe and "
             "preserve stride") ||
      !Check(adapter.Statistics().dropped_backpressure_frames == 1 &&
                 adapter.Statistics().pending_frames == 2,
             "bounded queue statistics must be truthful")) {
    return false;
  }
  fake->CompleteFirst();
  if (!Check(output.size() == 1 && output[0].keyframe &&
                 adapter.Statistics().pending_frames == 1,
             "completed keyframe access unit must reach the common sink")) {
    return false;
  }
  if (!Check(adapter.Encode(Frame(4, 4, 24, 14), true),
             "explicit keyframe request should be accepted") ||
      !Check(fake->pending.back().keyframe,
             "explicit keyframe request must reach the backend")) {
    return false;
  }
  fake->CompleteFirst();
  fake->CompleteFirst();
  return Check(adapter.Statistics().emitted_access_units == 3 &&
                   adapter.Statistics().pending_frames == 0,
               "all accepted submissions must settle exactly once");
}

bool TestSoftwareFallbackRequiresQualification() {
  {
    auto backend = std::make_unique<FakeBackend>();
    FakeBackend* fake = backend.get();
    fake->hardware_available = false;
    encoder::VideoToolboxH264Encoder adapter(
        std::move(backend), {.allow_apple_software_fallback = true,
                             .apple_software_fallback_qualified = false});
    if (!Check(adapter.ProbeReadiness() == common::ReadinessState::kUnavailable,
               "unqualified software fallback must not advertise ready") ||
        !Check(
            !adapter.Configure(Configuration(), [](common::H264AccessUnit) {}),
            "unqualified software fallback must not configure") ||
        !Check(fake->configured_kinds.empty(),
               "unqualified fallback must not even attempt software")) {
      return false;
    }
  }

  auto backend = std::make_unique<FakeBackend>();
  FakeBackend* fake = backend.get();
  fake->hardware_available = true;
  fake->hardware_configure_succeeds = false;
  encoder::VideoToolboxH264Encoder adapter(
      std::move(backend), {.allow_apple_software_fallback = true,
                           .apple_software_fallback_qualified = true});
  return Check(
             adapter.Configure(Configuration(), [](common::H264AccessUnit) {}),
             "qualified Apple software fallback should configure") &&
         Check(
             fake->configured_kinds.size() == 2 &&
                 fake->configured_kinds[0] ==
                     encoder::VideoToolboxEncoderKind::kHardware &&
                 fake->configured_kinds[1] == encoder::VideoToolboxEncoderKind::
                                                  kQualifiedAppleSoftware &&
                 adapter.ActiveEncoderKind() ==
                     encoder::VideoToolboxEncoderKind::kQualifiedAppleSoftware,
             "software fallback must occur only after failed hardware "
             "preference");
}

// Default policy must ship software fallback ENABLED and QUALIFIED.
//
// The counterexample that forced this: on a Mac Pro 6,1 the hardware probe
// returns -12903 (kVTVideoEncoderNotAvailableNow) while a software-only
// VTCompressionSession creates successfully. With fallback defaulted off, the
// cold readiness probe reported encoder=false and the runtime profile resolved
// to `unavailable`, so the host advertised nothing even though it could encode.
// A hardware-spec inference is not a capability probe.
//
// Hardware preference is unchanged, the real software-session probe is still
// required, and explicit opt-out still fails closed.
bool TestSoftwareFallbackDefaultsOnAndQualified() {
  {
    // DEFAULT-CONSTRUCTED policy, hardware missing, software present.
    auto backend = std::make_unique<FakeBackend>();
    FakeBackend* fake = backend.get();
    fake->hardware_available = false;
    encoder::VideoToolboxH264Encoder adapter(std::move(backend));
    if (!Check(adapter.ProbeReadiness() == common::ReadinessState::kReady,
               "default policy must advertise ready when only software encodes") ||
        !Check(adapter.Configure(Configuration(), [](common::H264AccessUnit) {}),
               "default policy must configure the software encoder") ||
        !Check(adapter.ActiveEncoderKind() ==
                   encoder::VideoToolboxEncoderKind::kQualifiedAppleSoftware,
               "default policy must land on the qualified software kind")) {
      return false;
    }
  }
  {
    // The software probe stays load-bearing: no software session, no readiness.
    auto backend = std::make_unique<FakeBackend>();
    FakeBackend* fake = backend.get();
    fake->hardware_available = false;
    fake->software_available = false;
    encoder::VideoToolboxH264Encoder adapter(std::move(backend));
    if (!Check(adapter.ProbeReadiness() == common::ReadinessState::kUnavailable,
               "default policy must not advertise ready without a software session")) {
      return false;
    }
  }
  {
    // Hardware still wins when present; software is never attempted first.
    auto backend = std::make_unique<FakeBackend>();
    FakeBackend* fake = backend.get();
    fake->hardware_available = true;
    encoder::VideoToolboxH264Encoder adapter(std::move(backend));
    if (!Check(adapter.Configure(Configuration(), [](common::H264AccessUnit) {}),
               "hardware-first configure must succeed") ||
        !Check(fake->configured_kinds.size() == 1 &&
                   fake->configured_kinds[0] ==
                       encoder::VideoToolboxEncoderKind::kHardware,
               "hardware present must not attempt software fallback")) {
      return false;
    }
  }
  {
    // EXPLICIT opt-out must still fail closed, on either key.
    auto disabled = std::make_unique<FakeBackend>();
    FakeBackend* fake_disabled = disabled.get();
    fake_disabled->hardware_available = false;
    encoder::VideoToolboxH264Encoder off(
        std::move(disabled), {.allow_apple_software_fallback = false,
                              .apple_software_fallback_qualified = true});
    if (!Check(off.ProbeReadiness() == common::ReadinessState::kUnavailable,
               "explicit allow=false must fail closed") ||
        !Check(!off.Configure(Configuration(), [](common::H264AccessUnit) {}),
               "explicit allow=false must not configure") ||
        !Check(fake_disabled->configured_kinds.empty(),
               "explicit allow=false must not attempt software")) {
      return false;
    }
    auto unqualified = std::make_unique<FakeBackend>();
    unqualified->hardware_available = false;
    encoder::VideoToolboxH264Encoder unq(
        std::move(unqualified), {.allow_apple_software_fallback = true,
                                 .apple_software_fallback_qualified = false});
    if (!Check(unq.ProbeReadiness() == common::ReadinessState::kUnavailable,
               "explicit qualified=false must fail closed")) {
      return false;
    }
  }
  return true;
}

bool TestLowBitrateTargetKeepsEncoderRunning() {
  auto backend = std::make_unique<FakeBackend>();
  FakeBackend* fake = backend.get();
  encoder::VideoToolboxH264Encoder adapter(std::move(backend));
  if (!Check(adapter.Configure(Configuration(1920, 1080),
                               [](common::H264AccessUnit) {}),
             "initial quality should configure")) {
    return false;
  }
  const auto initial = adapter.Configuration();
  // Congestion control on a fresh path reports tens of kbps. That used to stop
  // the running session and then fail validation, leaving no encoder at all.
  if (!Check(initial.has_value() &&
                 adapter.ReconfigureFromQualitySelection(
                     {.id = "estimate",
                      .width = static_cast<int>(initial->encoded_pixels.width),
                      .height = static_cast<int>(initial->encoded_pixels.height),
                      .fps = static_cast<int>(initial->frame_rate),
                      .bitrate_bps = 34'167}),
             "a bitrate-only estimate is accepted") ||
      !Check(fake->configurations.size() == 1,
             "a bitrate-only estimate does not rebuild the session") ||
      !Check(adapter.Encode(Frame(1920, 1080, 7680, 22), false),
             "the encoder still encodes after a low estimate")) {
    return false;
  }
  if (!Check(adapter.ReconfigureFromQualitySelection({.id = "720p15",
                                                      .width = 1280,
                                                      .height = 720,
                                                      .fps = 15,
                                                      .bitrate_bps = 44'167}),
             "a resize with a tiny estimate is clamped, not refused")) {
    return false;
  }
  const auto resized = adapter.Configuration();
  return Check(resized.has_value() && resized->bitrate_bps >= 100'000 &&
                   resized->encoded_pixels.width == 1280,
               "the clamped bitrate reaches the new configuration");
}

bool TestLowBitrateTargetWhileBackloggedKeepsEncoderRunning() {
  // Node m3 (two 5K displays): the encoder was already dropping frames when
  // the first quality target of a fresh path arrived, below the ladder floor.
  // Discounting that target for the backlog aborted the worker on every
  // connect.
  auto backend = std::make_unique<FakeBackend>();
  FakeBackend* fake = backend.get();
  encoder::VideoToolboxH264Encoder adapter(std::move(backend), {},
                                           {.max_pending_frames = 1,
                                            .max_dimension = 8'192,
                                            .max_input_bytes = 1024,
                                            .max_copy_bytes_per_frame = 2048,
                                            .max_access_unit_bytes = 1024});
  if (!Check(adapter.Configure(Configuration(), [](common::H264AccessUnit) {}),
             "backlog test should configure") ||
      !Check(adapter.Encode(Frame(4, 4, 24, 31), false),
             "the first frame fills the queue") ||
      !Check(!adapter.Encode(Frame(4, 4, 24, 32), false) &&
                 adapter.Statistics().dropped_backpressure_frames == 1,
             "the next frame is dropped as backlog")) {
    return false;
  }
  if (!Check(adapter.ReconfigureFromQualitySelection({.id = "estimate",
                                                      .width = 4,
                                                      .height = 4,
                                                      .fps = 30,
                                                      .bitrate_bps = 34'167}),
             "a sub-floor estimate is accepted while backlogged")) {
    return false;
  }
  const auto configuration = adapter.Configuration();
  if (!Check(configuration.has_value() &&
                 configuration->bitrate_bps >= 100'000,
             "the sub-floor estimate is clamped for VideoToolbox")) {
    return false;
  }
  fake->CompleteFirst();
  return Check(adapter.Encode(Frame(4, 4, 24, 33), false),
               "the encoder keeps encoding after the estimate");
}

bool TestQualityReconfigureAndAsyncFailure() {
  auto backend = std::make_unique<FakeBackend>();
  FakeBackend* fake = backend.get();
  encoder::VideoToolboxH264Encoder adapter(std::move(backend));
  std::uint32_t delivered = 0;
  if (!Check(adapter.Configure(Configuration(1920, 1080),
                               [&](common::H264AccessUnit) { ++delivered; }),
             "initial quality should configure") ||
      !Check(
          adapter.ReconfigureFromQualitySelection({.id = "720p15",
                                                   .width = 1280,
                                                   .height = 720,
                                                   .fps = 15,
                                                   .bitrate_bps = 1'800'000}),
          "common quality selection should reconfigure")) {
    return false;
  }
  const auto configuration = adapter.Configuration();
  if (!Check(configuration.has_value() &&
                 configuration->encoded_pixels.width == 1280 &&
                 configuration->encoded_pixels.height == 720 &&
                 configuration->frame_rate == 15 &&
                 configuration->bitrate_bps == 1'800'000 &&
                 fake->configurations.size() == 2,
             "quality ladder values must reach encoder configuration")) {
    return false;
  }

  if (!Check(adapter.Encode(Frame(1920, 1080, 7680, 21), false),
             "post-reconfigure frame should be accepted") ||
      !Check(fake->pending.back().keyframe,
             "first frame after quality reconfigure must be a keyframe")) {
    return false;
  }
  fake->FailFirst();
  return Check(adapter.Statistics().failed_frames == 1 &&
                   adapter.Statistics().pending_frames == 0 && delivered == 0 &&
                   adapter.LastError().code ==
                       encoder::VideoToolboxEncoderErrorCode::kEncodeFailed,
               "asynchronous backend failure must settle and expose the row");
}

bool TestQualityPreferenceBeforeEncoderStartsIsAppliedOnFirstConfigure() {
  auto backend = std::make_unique<FakeBackend>();
  FakeBackend* fake = backend.get();
  encoder::VideoToolboxH264Encoder adapter(std::move(backend));
  if (!Check(adapter.ReconfigureFromQualitySelection({.id = "ultra",
                                                     .width = 2560,
                                                     .height = 1440,
                                                     .fps = 30,
                                                     .bitrate_bps = 12'000'000}),
             "a quality preference arriving before the encoder starts is deferred") ||
      !Check(adapter.Configure(Configuration(1920, 1080),
                               [](common::H264AccessUnit) {}),
             "the deferred quality preference must not make first configure unavailable")) {
    return false;
  }
  const auto configuration = adapter.Configuration();
  return Check(configuration.has_value() &&
                   configuration->encoded_pixels.width == 2560 &&
                   configuration->encoded_pixels.height == 1440 &&
                   configuration->frame_rate == 30 &&
                   configuration->bitrate_bps == 12'000'000 &&
                   fake->configurations.size() == 1,
               "the first live encoder session must use the pending quality selection");
}

bool TestStopIgnoresLateOutput() {
  auto backend = std::make_unique<FakeBackend>();
  FakeBackend* fake = backend.get();
  encoder::VideoToolboxH264Encoder adapter(std::move(backend));
  std::uint32_t delivered = 0;
  if (!Check(adapter.Configure(Configuration(),
                               [&](common::H264AccessUnit) { ++delivered; }),
             "late-output test should configure") ||
      !Check(adapter.Encode(Frame(), false),
             "late-output test should accept one frame")) {
    return false;
  }
  adapter.Stop();
  fake->CompleteFirst();
  return Check(delivered == 0 &&
                   adapter.Statistics().ignored_late_outputs == 1 &&
                   adapter.Statistics().pending_frames == 0 && fake->stopped,
               "terminal stop must fence stale VideoToolbox output");
}

class TestLazyPixelBufferStorage final : public common::FrameStorage {
 public:
  explicit TestLazyPixelBufferStorage(CVPixelBufferRef pixel_buffer)
      : pixel_buffer_(pixel_buffer) {
    if (pixel_buffer_ != nullptr) {
      CVPixelBufferRetain(pixel_buffer_);
      size_ = CVPixelBufferGetDataSize(pixel_buffer_);
      if (size_ == 0) {
        size_ = CVPixelBufferGetBytesPerRow(pixel_buffer_) *
                CVPixelBufferGetHeight(pixel_buffer_);
      }
    }
  }

  ~TestLazyPixelBufferStorage() override {
    if (pixel_buffer_ == nullptr) return;
    if (locked_) {
      CVPixelBufferUnlockBaseAddress(pixel_buffer_,
                                     kCVPixelBufferLock_ReadOnly);
    }
    CVPixelBufferRelease(pixel_buffer_);
  }

  const std::byte* data() const noexcept override {
    std::unique_lock lock(mutex_);
    if (locked_) return data_;
    if (pixel_buffer_ == nullptr) return nullptr;
    cv_.wait(lock, [this]() { return pins_ == 0 || locked_; });
    if (locked_) return data_;
    if (CVPixelBufferLockBaseAddress(pixel_buffer_,
                                     kCVPixelBufferLock_ReadOnly) !=
        kCVReturnSuccess) {
      return nullptr;
    }
    locked_ = true;
    data_ = static_cast<const std::byte*>(
        CVPixelBufferGetBaseAddress(pixel_buffer_));
    return data_;
  }

  std::size_t size() const noexcept override {
    std::lock_guard lock(mutex_);
    return size_;
  }

  bool has_valid_backing() const noexcept override {
    std::lock_guard lock(mutex_);
    return pixel_buffer_ != nullptr && (!locked_ || data_ != nullptr);
  }

  const void* native_handle() const noexcept override {
    std::lock_guard lock(mutex_);
    return (pixel_buffer_ != nullptr && !locked_) ? pixel_buffer_ : nullptr;
  }

  std::uint32_t native_handle_tag() const noexcept override {
    std::lock_guard lock(mutex_);
    return (pixel_buffer_ != nullptr && !locked_)
               ? common::FrameStorage::kNativeHandleTagCoreVideoPixelBuffer
               : common::FrameStorage::kNativeHandleTagNone;
  }

  const void* AcquireNativeHandle() const noexcept override {
    std::lock_guard lock(mutex_);
    if (pixel_buffer_ == nullptr || locked_) return nullptr;
    CVPixelBufferRetain(pixel_buffer_);
    ++pins_;
    return pixel_buffer_;
  }

  void ReleaseNativeHandle(const void* handle) const noexcept override {
    if (handle == nullptr) return;
    std::lock_guard lock(mutex_);
    CVPixelBufferRelease(
        static_cast<CVPixelBufferRef>(const_cast<void*>(handle)));
    if (pins_ > 0 && --pins_ == 0) {
      cv_.notify_all();
    }
  }

 private:
  CVPixelBufferRef pixel_buffer_ = nullptr;
  mutable std::mutex mutex_;
  mutable std::condition_variable cv_;
  mutable bool locked_ = false;
  mutable std::uint32_t pins_ = 0;
  mutable const std::byte* data_ = nullptr;
  std::size_t size_ = 0;
};

common::CapturedFrame MakeTestPixelBufferFrame(
    std::uint32_t width,
    std::uint32_t height,
    bool iosurface_backed,
    bool attach_display_p3,
    std::int64_t timestamp_us) {
  NSDictionary* attributes = iosurface_backed ? @{
    (__bridge NSString*)kCVPixelBufferIOSurfacePropertiesKey : @{},
    (__bridge NSString*)kCVPixelBufferMetalCompatibilityKey : @YES,
  }
                                              : @{};
  CVPixelBufferRef pb = nullptr;
  if (CVPixelBufferCreate(
          kCFAllocatorDefault, width, height, kCVPixelFormatType_32BGRA,
          (__bridge CFDictionaryRef)attributes, &pb) != kCVReturnSuccess ||
      pb == nullptr) {
    return {};
  }
  if (CVPixelBufferLockBaseAddress(pb, 0) == kCVReturnSuccess) {
    auto* bytes = static_cast<std::uint8_t*>(CVPixelBufferGetBaseAddress(pb));
    const std::size_t row_bytes = CVPixelBufferGetBytesPerRow(pb);
    for (std::uint32_t y = 0; y < height; ++y) {
      for (std::uint32_t x = 0; x < width; ++x) {
        const std::size_t idx = static_cast<std::size_t>(y) * row_bytes + x * 4;
        bytes[idx + 0] = static_cast<std::uint8_t>((x + y) & 0xff);
        bytes[idx + 1] = static_cast<std::uint8_t>((x * 2) & 0xff);
        bytes[idx + 2] = static_cast<std::uint8_t>((y * 2) & 0xff);
        bytes[idx + 3] = 0xff;
      }
    }
    CVPixelBufferUnlockBaseAddress(pb, 0);
  }
  if (attach_display_p3) {
    CVBufferSetAttachment(pb, kCVImageBufferColorPrimariesKey,
                          kCVImageBufferColorPrimaries_P3_D65,
                          kCVAttachmentMode_ShouldPropagate);
  }
  const std::uint32_t row_bytes =
      static_cast<std::uint32_t>(CVPixelBufferGetBytesPerRow(pb));
  auto storage = std::make_shared<TestLazyPixelBufferStorage>(pb);
  CVPixelBufferRelease(pb);
  return common::CapturedFrame{
      .encoded_pixels = {width, height},
      .pixel_format = common::PixelFormat::kBgra8888,
      .row_bytes = row_bytes,
      .capture_time_us = timestamp_us,
      .color_primaries = attach_display_p3 ? common::ColorPrimaries::kDisplayP3
                                           : common::ColorPrimaries::kUnspecified,
      .storage = std::move(storage),
  };
}

bool TestZeroCopyAndFallbackEncodeContract() {
  encoder::VideoToolboxH264Encoder live_encoder;
  if (!Check(live_encoder.ProbeReadiness() == common::ReadinessState::kReady,
             "macOS VideoToolbox must report Ready with hardware or qualified Apple software")) {
    return false;
  }

  std::mutex out_mutex;
  std::condition_variable out_cv;
  std::vector<common::H264AccessUnit> units;
  auto sink = [&](common::H264AccessUnit au) {
    std::lock_guard lock(out_mutex);
    units.push_back(std::move(au));
    out_cv.notify_all();
  };
  auto wait_units = [&](std::size_t expected) {
    std::unique_lock lock(out_mutex);
    return out_cv.wait_for(lock, std::chrono::seconds(5),
                           [&]() { return units.size() >= expected; });
  };

  // 1. Direct zero-copy passthrough (128x128 -> 128x128)
  if (!Check(live_encoder.Configure(Configuration(128, 128), sink),
             "real VideoToolbox encoder must configure for 128x128")) {
    return false;
  }
  common::CapturedFrame direct_frame =
      MakeTestPixelBufferFrame(128, 128, /*iosurface_backed=*/true,
                               /*attach_display_p3=*/true, 1000);
  if (!Check(direct_frame.IsValid() &&
                 live_encoder.Encode(direct_frame, true),
             "direct zero-copy IOSurface encode must succeed") ||
      !Check(wait_units(1), "direct zero-copy must emit H.264 access unit")) {
    return false;
  }
  auto stats = live_encoder.Statistics();
  if (!Check(stats.accepted_frames == 1 && stats.zero_copy_frames == 1 &&
                 stats.copied_frames == 0 &&
                 direct_frame.storage->native_handle() != nullptr,
             "direct zero-copy must skip CopyBgraRows and leave IOSurface unlocked")) {
    return false;
  }

  // 2. Scaled zero-copy GPU transfer (256x256 -> 128x128)
  common::CapturedFrame scaled_frame =
      MakeTestPixelBufferFrame(256, 256, /*iosurface_backed=*/true,
                               /*attach_display_p3=*/true, 2000);
  if (!Check(scaled_frame.IsValid() &&
                 live_encoder.Encode(scaled_frame, false),
             "scaled zero-copy IOSurface encode must succeed") ||
      !Check(wait_units(2), "scaled zero-copy must emit H.264 access unit")) {
    return false;
  }
  stats = live_encoder.Statistics();
  if (!Check(stats.accepted_frames == 2 && stats.zero_copy_frames == 2 &&
                 stats.copied_frames == 0 &&
                 scaled_frame.storage->native_handle() != nullptr,
             "scaled zero-copy must use GPU VTPixelTransfer without CPU lock")) {
    return false;
  }

  // 3. Fallback when CVPixelBuffer is already CPU-locked via data()
  common::CapturedFrame locked_frame =
      MakeTestPixelBufferFrame(128, 128, /*iosurface_backed=*/true,
                               /*attach_display_p3=*/true, 3000);
  if (!Check(locked_frame.storage->data() != nullptr &&
                 locked_frame.storage->native_handle() == nullptr &&
                 live_encoder.Encode(locked_frame, false),
             "CPU-locked frame must smoothly fall back to CopyBgraRows") ||
      !Check(wait_units(3), "CPU-locked fallback must emit H.264 access unit")) {
    return false;
  }
  stats = live_encoder.Statistics();
  if (!Check(stats.zero_copy_frames == 2 && stats.copied_frames == 1,
             "CPU-locked frame must increment copied_frames, not zero_copy_frames")) {
    return false;
  }

  // 4. Fallback for non-IOSurface CVPixelBuffer and synthetic Bytes (privacy curtain)
  common::CapturedFrame non_io_frame =
      MakeTestPixelBufferFrame(128, 128, /*iosurface_backed=*/false,
                               /*attach_display_p3=*/true, 4000);
  common::CapturedFrame synthetic_shield = Frame(128, 128, 128 * 4, 5000);
  if (!Check(non_io_frame.IsValid() && live_encoder.Encode(non_io_frame, false) &&
                 synthetic_shield.IsValid() &&
                 live_encoder.Encode(synthetic_shield, false),
             "non-IOSurface and synthetic/privacy frames must fall back smoothly") ||
      !Check(wait_units(5), "fallback frames must emit H.264 access units")) {
    return false;
  }
  stats = live_encoder.Statistics();
  if (!Check(stats.zero_copy_frames == 2 && stats.copied_frames == 3,
             "non-IOSurface and synthetic frames must use copy path")) {
    return false;
  }

  // 5. Same-frame smooth fallback + sticky session disable when passthrough fails
  if (!Check(live_encoder.Configure(Configuration(128, 128), sink),
             "reconfigure for zero-copy fallback recovery test must succeed")) {
    return false;
  }
  {
    encoder::video_toolbox_detail::ScopedForceZeroCopySubmitFailureForTest
        force_fail;
    common::CapturedFrame fallback_frame1 =
        MakeTestPixelBufferFrame(128, 128, /*iosurface_backed=*/true,
                                 /*attach_display_p3=*/true, 6000);
    if (!Check(live_encoder.Encode(fallback_frame1, true),
               "zero-copy submission failure must recover on the same frame via copy") ||
        !Check(wait_units(6), "same-frame fallback must emit H.264 access unit")) {
      return false;
    }
  }
  common::CapturedFrame fallback_frame2 =
      MakeTestPixelBufferFrame(128, 128, /*iosurface_backed=*/true,
                               /*attach_display_p3=*/true, 7000);
  if (!Check(live_encoder.Encode(fallback_frame2, false),
             "subsequent frame after fallback must keep using copy cleanly") ||
      !Check(wait_units(7), "sticky copy fallback must emit H.264 access unit")) {
    return false;
  }
  stats = live_encoder.Statistics();
  if (!Check(stats.zero_copy_frames == 2 && stats.copied_frames == 5,
             "failed zero-copy session must stay on copy path until reconfigure")) {
    return false;
  }

  // Reconfigure resets sticky fallback and resumes zero-copy + concurrent CPU read safety.
  if (!Check(live_encoder.Configure(Configuration(128, 128), sink),
             "reconfigure after sticky fallback must succeed")) {
    return false;
  }
  common::CapturedFrame shared_frame =
      MakeTestPixelBufferFrame(128, 128, /*iosurface_backed=*/true,
                               /*attach_display_p3=*/true, 8000);
  std::atomic<bool> cpu_ok{false};
  std::atomic<bool> h264_ok{false};
  std::thread cpu_consumer([&]() {
    cpu_ok.store(shared_frame.storage->data() != nullptr);
  });
  std::thread h264_consumer([&]() {
    h264_ok.store(live_encoder.Encode(shared_frame, true));
  });
  cpu_consumer.join();
  h264_consumer.join();
  if (!Check(cpu_ok.load() && h264_ok.load() && wait_units(8),
             "concurrent zero-copy H.264 + lazy CPU data() read must succeed cleanly")) {
    return false;
  }
  live_encoder.Stop();
  return true;
}

}  // namespace

int main() {
  @autoreleasepool {
    return TestPaddedBgraCopyHonorsBothStrides() &&
                   TestBoundedAvccToAnnexBContract() &&
                   TestHardwarePreferenceKeyframesAndQueueBound() &&
                   TestSoftwareFallbackRequiresQualification() &&
                   TestSoftwareFallbackDefaultsOnAndQualified() &&
                   TestLowBitrateTargetKeepsEncoderRunning() &&
                   TestLowBitrateTargetWhileBackloggedKeepsEncoderRunning() &&
                   TestQualityReconfigureAndAsyncFailure() &&
                   TestQualityPreferenceBeforeEncoderStartsIsAppliedOnFirstConfigure() &&
                   TestStopIgnoresLateOutput() &&
                   TestZeroCopyAndFallbackEncodeContract()
               ? 0
               : 1;
  }
}
