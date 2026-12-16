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

#include "screen_capture_kit_adapter.h"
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
  bool update_bitrate_succeeds = true;
  bool stopped = false;
  std::vector<encoder::VideoToolboxEncoderKind> configured_kinds;
  std::vector<common::EncoderConfiguration> configurations;
  std::vector<std::uint32_t> updated_bitrates;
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

  bool UpdateBitrate(std::uint32_t bitrate_bps,
                     encoder::VideoToolboxEncoderError* error) override {
    if (!update_bitrate_succeeds) {
      if (error != nullptr) {
        *error = {encoder::VideoToolboxEncoderErrorCode::kEncoderPropertyRejected,
                  "fake UpdateBitrate rejection"};
      }
      return false;
    }
    updated_bitrates.push_back(bitrate_bps);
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

class FailingLazyCpuStorage final : public common::FrameStorage {
 public:
  FailingLazyCpuStorage(bool null_on_map, std::size_t initial_size)
      : null_on_map_(null_on_map),
        reported_size_(initial_size),
        bytes_(initial_size, std::byte{0x11}) {}

  const std::byte* data() const noexcept override {
    if (null_on_map_) {
      return nullptr;
    }
    reported_size_ = 16;
    return bytes_.data();
  }

  std::size_t size() const noexcept override { return reported_size_; }
  bool has_valid_backing() const noexcept override { return true; }

 private:
  bool null_on_map_ = true;
  mutable std::size_t reported_size_ = 0;
  std::vector<std::byte> bytes_;
};

bool TestCopyFallbackFailureCleansPendingAndRecovers() {
  for (bool null_map : {true, false}) {
    common::CapturedFrame bad_frame{
        .encoded_pixels = {128, 128},
        .pixel_format = common::PixelFormat::kBgra8888,
        .row_bytes = 128 * 4,
        .capture_time_us = 100,
        .storage = std::make_shared<FailingLazyCpuStorage>(
            null_map, 128U * 4U * 128U),
    };
    std::vector<std::byte> dst(128U * 4U * 128U);
    encoder::VideoToolboxEncoderError error;
    if (!Check(bad_frame.IsValid() &&
                   !encoder::video_toolbox_detail::CopyBgraFrameRows(
                       bad_frame, dst.data(), 128 * 4, dst.size(), nullptr,
                       &error) &&
                   error.code ==
                       encoder::VideoToolboxEncoderErrorCode::kUnsupportedFrame,
               "CopyBgraFrameRows must fail closed when lazy CPU map fails")) {
      return false;
    }
  }

  encoder::VideoToolboxH264Encoder live_encoder;
  std::mutex out_mutex;
  std::condition_variable out_cv;
  std::vector<common::H264AccessUnit> units;
  auto sink = [&](common::H264AccessUnit au) {
    std::lock_guard lock(out_mutex);
    units.push_back(std::move(au));
    out_cv.notify_all();
  };
  if (!Check(live_encoder.Configure(Configuration(128, 128), sink),
             "live encoder must configure for CPU-map failure test")) {
    return false;
  }

  for (int i = 0; i < 2; ++i) {
    const bool null_map = (i == 0);
    common::CapturedFrame bad_frame{
        .encoded_pixels = {128, 128},
        .pixel_format = common::PixelFormat::kBgra8888,
        .row_bytes = 128 * 4,
        .capture_time_us = 1000 + i * 1000,
        .storage = std::make_shared<FailingLazyCpuStorage>(
            null_map, 128U * 4U * 128U),
    };
    if (!Check(!live_encoder.Encode(bad_frame, true),
               "encoder must reject frame when lazy CPU mapping fails") ||
        !Check(live_encoder.Statistics().pending_frames == 0 &&
                   live_encoder.Statistics().failed_frames ==
                       static_cast<std::uint64_t>(i + 1) &&
                   live_encoder.LastError().code ==
                       encoder::VideoToolboxEncoderErrorCode::kUnsupportedFrame,
               "failed lazy CPU map must reject pending state cleanly")) {
      return false;
    }
  }

  common::CapturedFrame good_frame = Frame(128, 128, 128 * 4, 3000);
  if (!Check(live_encoder.Encode(good_frame, false),
             "valid frame after CPU-map failure must encode normally")) {
    return false;
  }
  std::unique_lock lock(out_mutex);
  const bool emitted = out_cv.wait_for(
      lock, std::chrono::seconds(5), [&]() { return units.size() == 1; });
  lock.unlock();
  live_encoder.Stop();
  return Check(emitted && units[0].keyframe &&
                   live_encoder.Statistics().pending_frames == 0,
               "recovered frame after CPU-map failure must emit clean keyframe");
}

common::CapturedFrame MakeTestPixelBufferFrame(
    std::uint32_t width,
    std::uint32_t height,
    bool iosurface_backed,
    bool attach_display_p3,
    std::int64_t timestamp_us,
    std::function<std::uint32_t()>* out_pin_probe = nullptr) {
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
  // Use the real production PixelBufferStorage via ScreenCaptureKit test seam.
  auto created =
      encoder::screen_capture_kit_detail::CreateNativeFrameStorageWithPinProbeForTest(
          pb);
  if (out_pin_probe != nullptr) {
    *out_pin_probe = std::move(created.active_native_pin_count);
  }
  CVPixelBufferRelease(pb);
  return common::CapturedFrame{
      .encoded_pixels = {width, height},
      .pixel_format = common::PixelFormat::kBgra8888,
      .row_bytes = row_bytes,
      .capture_time_us = timestamp_us,
      .color_primaries = attach_display_p3 ? common::ColorPrimaries::kDisplayP3
                                           : common::ColorPrimaries::kUnspecified,
      .storage = std::move(created.storage),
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
  //    at BOTH real VideoToolbox boundaries (VTCompressionSessionEncodeFrame &
  //    VTPixelTransferSessionTransferImage).
  if (!Check(live_encoder.Configure(Configuration(128, 128), sink),
             "reconfigure for zero-copy fallback recovery test must succeed")) {
    return false;
  }
  {
    encoder::video_toolbox_detail::ScopedForceZeroCopySubmitFailureForTest
        force_fail(encoder::video_toolbox_detail::ZeroCopyFailureModeForTest::
                       kEncodeSubmit);
    common::CapturedFrame fallback_frame1 =
        MakeTestPixelBufferFrame(128, 128, /*iosurface_backed=*/true,
                                 /*attach_display_p3=*/true, 6000);
    if (!Check(live_encoder.Encode(fallback_frame1, true),
               "zero-copy encode submit failure must recover on the same frame via copy") ||
        !Check(wait_units(6) &&
                   units.back().presentation_time_us == 6000 &&
                   live_encoder.Statistics().pending_frames == 0,
               "same-frame encode fallback must emit one H.264 access unit")) {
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

  // Scaled VTPixelTransferSessionTransferImage failure boundary + recovery.
  if (!Check(live_encoder.Configure(Configuration(128, 128), sink),
             "reconfigure before pixel-transfer failure test must succeed")) {
    return false;
  }
  {
    encoder::video_toolbox_detail::ScopedForceZeroCopySubmitFailureForTest
        force_transfer_fail(encoder::video_toolbox_detail::
                                ZeroCopyFailureModeForTest::kPixelTransfer);
    common::CapturedFrame scaled_fail =
        MakeTestPixelBufferFrame(256, 256, /*iosurface_backed=*/true,
                                 /*attach_display_p3=*/true, 7500);
    if (!Check(live_encoder.Encode(scaled_fail, true),
               "scaled VTPixelTransfer failure must fall back on same frame") ||
        !Check(wait_units(8) &&
                   units.back().presentation_time_us == 7500 &&
                   live_encoder.Statistics().pending_frames == 0,
               "scaled pixel-transfer fallback must emit one access unit")) {
      return false;
    }
  }
  common::CapturedFrame post_transfer_fail =
      MakeTestPixelBufferFrame(256, 256, /*iosurface_backed=*/true,
                               /*attach_display_p3=*/true, 7600);
  if (!Check(live_encoder.Encode(post_transfer_fail, false) && wait_units(9),
             "post transfer failure frame must stay sticky copy")) {
    return false;
  }
  stats = live_encoder.Statistics();
  if (!Check(stats.zero_copy_frames == 2 && stats.copied_frames == 7,
             "scaled VTPixelTransfer failure must record copied fallback frames")) {
    return false;
  }

  // Reconfigure resets sticky fallback and resumes zero-copy.
  if (!Check(live_encoder.Configure(Configuration(128, 128), sink),
             "reconfigure after sticky fallback must succeed")) {
    return false;
  }
  common::CapturedFrame restored_scaled =
      MakeTestPixelBufferFrame(256, 256, /*iosurface_backed=*/true,
                               /*attach_display_p3=*/true, 8000);
  if (!Check(live_encoder.Encode(restored_scaled, true) && wait_units(10),
             "reconfigured session must restore scaled zero-copy") ||
      !Check(live_encoder.Statistics().zero_copy_frames == 3 &&
                 live_encoder.Statistics().copied_frames == 7,
             "reconfigured session must restore zero_copy_frames")) {
    return false;
  }
  live_encoder.Stop();
  return true;
}

bool TestAsyncZeroCopyNativePinLifetimeFailureAndStop() {
  encoder::VideoToolboxH264Encoder live_encoder(
      {}, {.max_pending_frames = 2,
           .max_dimension = 8'192,
           .max_input_bytes = 128U * 1024U * 1024U,
           .max_copy_bytes_per_frame = 192U * 1024U * 1024U,
           .max_access_unit_bytes = 32U * 1024U * 1024U});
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
  auto wait_pending_zero = [&]() {
    for (int i = 0; i < 400; ++i) {
      if (live_encoder.Statistics().pending_frames == 0) {
        return true;
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }
    return live_encoder.Statistics().pending_frames == 0;
  };

  if (!Check(live_encoder.Configure(Configuration(128, 128), sink),
             "encoder must configure for async native pin lifetime tests")) {
    return false;
  }

  // 1a. VT-only pin (NO extra_pin): data() must stay blocked after Encode()
  //     returns solely because FrameContext holds native_pin until callback.
  {
    encoder::video_toolbox_detail::ScopedZeroCopyCallbackGateForTest gate;
    std::function<std::uint32_t()> vt_pins;
    common::CapturedFrame vt_only = MakeTestPixelBufferFrame(
        128, 128, /*iosurface_backed=*/true,
        /*attach_display_p3=*/true, 10'000, &vt_pins);
    if (!Check(vt_only.IsValid() && live_encoder.Encode(vt_only, true) &&
                   gate.WaitUntilEntered(5'000),
               "VT-only unscaled zero-copy frame must enter gated callback")) {
      return false;
    }
    const auto during_vt = live_encoder.Statistics();
    const std::uint32_t pins_during_vt = vt_pins();
    if (!Check(during_vt.zero_copy_frames == 1 &&
                   during_vt.pending_frames == 1 && pins_during_vt == 1,
               "VT-only zero-copy frame must keep exactly 1 active pin after Encode returns")) {
      return false;
    }
    std::atomic<bool> cpu_entered{false};
    std::atomic<bool> cpu_done{false};
    const std::byte* mapped_ptr = nullptr;
    std::thread cpu_reader([&]() {
      cpu_entered.store(true, std::memory_order_release);
      mapped_ptr = vt_only.storage->data();
      cpu_done.store(mapped_ptr != nullptr, std::memory_order_release);
    });
    while (!cpu_entered.load(std::memory_order_acquire)) {
      std::this_thread::yield();
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(30));
    const bool blocked_by_vt_alone = !cpu_done.load(std::memory_order_acquire);

    gate.Release();
    const bool emitted = wait_units(1);
    cpu_reader.join();
    if (!Check(blocked_by_vt_alone && emitted && cpu_done.load() &&
                   mapped_ptr != nullptr && vt_pins() == 0 &&
                   wait_pending_zero(),
               "VT-only pin must block data() until async VT completion then unblock cleanly")) {
      return false;
    }
  }

  // 1b. Multi-consumer pin ordering: acquire extra_pin while VT holds pin,
  //     release extra_pin FIRST while VT callback is still gated, and prove VT's
  //     remaining pin alone still blocks data() until VT callback releases.
  {
    encoder::video_toolbox_detail::ScopedZeroCopyCallbackGateForTest gate;
    std::function<std::uint32_t()> shared_pins;
    common::CapturedFrame shared = MakeTestPixelBufferFrame(
        128, 128, /*iosurface_backed=*/true,
        /*attach_display_p3=*/true, 15'000, &shared_pins);
    if (!Check(shared.IsValid() && live_encoder.Encode(shared, false) &&
                   gate.WaitUntilEntered(5'000),
               "multi-consumer frame must enter gated callback")) {
      return false;
    }
    const void* extra_pin = shared.storage->AcquireNativeHandle();
    const std::uint32_t two_pins = shared_pins();
    if (!Check(extra_pin != nullptr && two_pins == 2,
               "VT pin plus extra consumer pin must report 2 active pins")) {
      if (extra_pin != nullptr) {
        shared.storage->ReleaseNativeHandle(extra_pin);
      }
      return false;
    }
    std::atomic<bool> cpu_entered{false};
    std::atomic<bool> cpu_done{false};
    const std::byte* mapped_ptr = nullptr;
    std::thread cpu_reader([&]() {
      cpu_entered.store(true, std::memory_order_release);
      mapped_ptr = shared.storage->data();
      cpu_done.store(mapped_ptr != nullptr, std::memory_order_release);
    });
    while (!cpu_entered.load(std::memory_order_acquire)) {
      std::this_thread::yield();
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(20));
    const bool blocked_with_both = !cpu_done.load(std::memory_order_acquire);

    // Release extra_pin while VT callback is STILL gated: VT's pin alone must
    // keep data() blocked until gate.Release().
    shared.storage->ReleaseNativeHandle(extra_pin);
    std::this_thread::sleep_for(std::chrono::milliseconds(30));
    const std::uint32_t one_pin_after_extra = shared_pins();
    const bool still_blocked_by_vt_alone =
        !cpu_done.load(std::memory_order_acquire);

    gate.Release();
    const bool emitted = wait_units(2);
    cpu_reader.join();
    if (!Check(blocked_with_both && one_pin_after_extra == 1 &&
                   still_blocked_by_vt_alone && emitted && cpu_done.load() &&
                   mapped_ptr != nullptr && shared_pins() == 0 &&
                   wait_pending_zero(),
               "releasing extra_pin first must leave CPU blocked by VT pin until callback releases")) {
      return false;
    }
  }

  // 2. Async VT callback error (status != noErr) must block data() while
  //    in-flight and release native_pin cleanly on error without deadlock.
  {
    encoder::video_toolbox_detail::ScopedZeroCopyCallbackGateForTest fail_gate(
        /*fail_callback=*/true);
    std::function<std::uint32_t()> fail_pins;
    common::CapturedFrame failing_async = MakeTestPixelBufferFrame(
        128, 128, /*iosurface_backed=*/true,
        /*attach_display_p3=*/true, 20'000, &fail_pins);
    if (!Check(live_encoder.Encode(failing_async, false) &&
                   fail_gate.WaitUntilEntered(5'000) && fail_pins() == 1,
               "async failure test frame must hold 1 pin in VT callback")) {
      return false;
    }
    std::atomic<bool> cpu_entered{false};
    std::atomic<bool> cpu_done{false};
    const std::byte* mapped_ptr = nullptr;
    std::thread cpu_reader([&]() {
      cpu_entered.store(true, std::memory_order_release);
      mapped_ptr = failing_async.storage->data();
      cpu_done.store(mapped_ptr != nullptr, std::memory_order_release);
    });
    while (!cpu_entered.load(std::memory_order_acquire)) {
      std::this_thread::yield();
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(25));
    const bool blocked_before_error = !cpu_done.load(std::memory_order_acquire);

    fail_gate.Release();
    cpu_reader.join();
    if (!Check(blocked_before_error && cpu_done.load() &&
                   mapped_ptr != nullptr && fail_pins() == 0 &&
                   wait_pending_zero() &&
                   live_encoder.Statistics().failed_frames >= 1,
               "async VT callback error must block data() until failure and release pin cleanly")) {
      return false;
    }
  }

  // 3. Overlapping multi-frame in-flight backpressure & Stop() clean drain:
  //    verify pins stay held and block data() until Stop() flushes callbacks.
  {
    encoder::video_toolbox_detail::ScopedZeroCopyCallbackGateForTest stop_gate;
    std::function<std::uint32_t()> f1_pins;
    std::function<std::uint32_t()> f2_pins;
    common::CapturedFrame f1 = MakeTestPixelBufferFrame(
        128, 128, /*iosurface_backed=*/true,
        /*attach_display_p3=*/true, 30'000, &f1_pins);
    common::CapturedFrame f2 = MakeTestPixelBufferFrame(
        128, 128, /*iosurface_backed=*/true,
        /*attach_display_p3=*/true, 31'000, &f2_pins);
    common::CapturedFrame f3 =
        MakeTestPixelBufferFrame(128, 128, /*iosurface_backed=*/true,
                                 /*attach_display_p3=*/true, 32'000);
    if (!Check(live_encoder.Encode(f1, true) && live_encoder.Encode(f2, false) &&
                   stop_gate.WaitUntilEntered(5'000) &&
                   live_encoder.Statistics().pending_frames == 2 &&
                   f1_pins() == 1 && f2_pins() == 1,
               "two concurrent real PixelBufferStorage frames must stay pending with 1 pin each")) {
      return false;
    }
    if (!Check(!live_encoder.Encode(f3, false) &&
                   live_encoder.Statistics().dropped_backpressure_frames >= 1,
               "third concurrent frame must trigger finite-pool backpressure")) {
      return false;
    }
    std::atomic<bool> cpu_entered{false};
    std::atomic<bool> cpu_done{false};
    const std::byte* f1_ptr = nullptr;
    std::thread cpu_reader([&]() {
      cpu_entered.store(true, std::memory_order_release);
      f1_ptr = f1.storage->data();
      cpu_done.store(f1_ptr != nullptr, std::memory_order_release);
    });
    while (!cpu_entered.load(std::memory_order_acquire)) {
      std::this_thread::yield();
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(25));
    const bool blocked_before_stop = !cpu_done.load(std::memory_order_acquire);

    std::thread releaser([&]() {
      std::this_thread::sleep_for(std::chrono::milliseconds(25));
      stop_gate.Release();
    });
    live_encoder.Stop();
    releaser.join();
    cpu_reader.join();
    if (!Check(blocked_before_stop && cpu_done.load() && f1_ptr != nullptr &&
                   live_encoder.Statistics().pending_frames == 0 &&
                   f1_pins() == 0 && f2_pins() == 0 &&
                   f2.storage->data() != nullptr,
               "Stop() must unblock waiting CPU reader and release every pending native pin")) {
      return false;
    }
  }

  // 4. Reconfigure after Stop + recovery on subsequent zero-copy frame.
  if (!Check(live_encoder.Configure(Configuration(128, 128), sink),
             "reconfigure after Stop() must succeed")) {
    return false;
  }
  const std::size_t before_recovery = units.size();
  common::CapturedFrame recovered =
      MakeTestPixelBufferFrame(128, 128, /*iosurface_backed=*/true,
                               /*attach_display_p3=*/true, 40'000);
  const bool rec_ok =
      live_encoder.Encode(recovered, true) && wait_units(before_recovery + 1);
  live_encoder.Stop();
  return Check(rec_ok && live_encoder.Statistics().zero_copy_frames >= 1,
               "subsequent zero-copy frame after Stop/recovery must encode cleanly");
}

bool TestBitrateOnlyReconfigureUpdatesLiveRateAndRecovers() {
  auto backend = std::make_unique<FakeBackend>();
  FakeBackend* fake = backend.get();
  encoder::VideoToolboxH264Encoder adapter(std::move(backend));
  if (!Check(adapter.Configure(Configuration(1920, 1080),
                               [](common::H264AccessUnit) {}),
             "bitrate-only configure should succeed")) {
    return false;
  }

  // Same dimensions + fps triggers live UpdateBitrate without rebuilding or keyframe.
  if (!Check(adapter.ReconfigureFromQualitySelection({.id = "qhd120",
                                                      .width = 1920,
                                                      .height = 1080,
                                                      .fps = 30,
                                                      .bitrate_bps = 45'000'000}),
             "bitrate-only reconfigure to 45 Mbps should succeed") ||
      !Check(fake->configurations.size() == 1,
             "bitrate-only reconfigure must not rebuild VTCompressionSession") ||
      !Check(fake->updated_bitrates.size() == 1 &&
                 fake->updated_bitrates[0] == 45'000'000,
             "bitrate-only reconfigure must invoke UpdateBitrate") ||
      !Check(adapter.Configuration().has_value() &&
                 adapter.Configuration()->bitrate_bps == 45'000'000,
             "Configuration() must reflect dynamically updated bitrate")) {
    return false;
  }

  // Complete initial keyframe and verify next frame is NOT forced to an IDR.
  if (!Check(adapter.Encode(Frame(1920, 1080, 7680, 10), false) &&
                 fake->pending.back().keyframe,
             "initial frame produces keyframe")) {
    return false;
  }
  fake->CompleteFirst();
  if (!Check(adapter.Encode(Frame(1920, 1080, 7680, 20), false) &&
                 !fake->pending.back().keyframe,
             "bitrate-only update must not force an IDR keyframe")) {
    return false;
  }
  fake->CompleteFirst();

  // Identical bitrate is coalesced (no redundant VTSessionSetProperty churn).
  if (!Check(adapter.ReconfigureFromQualitySelection({.id = "qhd120",
                                                      .width = 1920,
                                                      .height = 1080,
                                                      .fps = 30,
                                                      .bitrate_bps = 45'000'000}),
             "coalesced bitrate update returns true") ||
      !Check(fake->updated_bitrates.size() == 1,
             "identical bitrate must not re-invoke UpdateBitrate")) {
    return false;
  }

  // Ceiling > 80 Mbps clamps gracefully to 80 Mbps (kMaxViewerVideoBitrateBps).
  if (!Check(adapter.ReconfigureFromQualitySelection({.id = "overshoot",
                                                      .width = 1920,
                                                      .height = 1080,
                                                      .fps = 30,
                                                      .bitrate_bps = 200'000'000}),
             "overshoot bitrate clamps cleanly") ||
      !Check(fake->updated_bitrates.size() == 2 &&
                 fake->updated_bitrates.back() == 80'000'000 &&
                 adapter.Configuration()->bitrate_bps == 80'000'000,
             "bitrate-only clamps to 80 Mbps ceiling")) {
    return false;
  }

  // Non-fatal UpdateBitrate rejection preserves running session and recovers.
  fake->update_bitrate_succeeds = false;
  if (!Check(adapter.ReconfigureFromQualitySelection({.id = "fallback",
                                                      .width = 1920,
                                                      .height = 1080,
                                                      .fps = 30,
                                                      .bitrate_bps = 25'000'000}),
             "non-fatal UpdateBitrate rejection keeps session running") ||
      !Check(fake->configurations.size() == 1 &&
                 adapter.Configuration()->bitrate_bps == 80'000'000 &&
                 adapter.LastError().code ==
                     encoder::VideoToolboxEncoderErrorCode::
                         kEncoderPropertyRejected,
             "rejection surfaces last_error without clobbering active bitrate") ||
      !Check(adapter.Encode(Frame(1920, 1080, 7680, 30), false),
             "encoder keeps encoding after UpdateBitrate error")) {
    return false;
  }
  fake->CompleteFirst();

  // Returning to the cached 80M bitrate after a failed UpdateBitrate must NOT be
  // deduplicated (guards against partial DataRateLimits failure drift), and
  // subsequent 25M retry succeeds.
  fake->update_bitrate_succeeds = true;
  if (!Check(adapter.ReconfigureFromQualitySelection({.id = "resync-80m",
                                                      .width = 1920,
                                                      .height = 1080,
                                                      .fps = 30,
                                                      .bitrate_bps = 80'000'000}),
             "returning to cached bitrate after failure must re-apply") ||
      !Check(fake->updated_bitrates.size() == 3 &&
                 fake->updated_bitrates.back() == 80'000'000 &&
                 adapter.Configuration()->bitrate_bps == 80'000'000,
             "unsynchronized bitrate state must rewrite cached bitrate without dedup") ||
      !Check(adapter.ReconfigureFromQualitySelection({.id = "recover",
                                                      .width = 1920,
                                                      .height = 1080,
                                                      .fps = 30,
                                                      .bitrate_bps = 25'000'000}),
             "encoder recovers UpdateBitrate cleanly") ||
      !Check(fake->updated_bitrates.size() == 4 &&
                 fake->updated_bitrates.back() == 25'000'000 &&
                 adapter.Configuration()->bitrate_bps == 25'000'000,
             "recovered UpdateBitrate updates live configuration")) {
    return false;
  }

  // Also prove a real Apple VideoToolbox compression session survives live bitrate update
  // AND recovers cleanly when DataRateLimits (2nd write) fails after AverageBitRate succeeds.
  encoder::VideoToolboxH264Encoder live_encoder;
  std::mutex out_mutex;
  std::condition_variable out_cv;
  std::vector<common::H264AccessUnit> units;
  auto sink = [&](common::H264AccessUnit au) {
    {
      std::lock_guard lock(out_mutex);
      units.push_back(std::move(au));
    }
    out_cv.notify_all();
  };
  auto wait_units = [&](std::size_t count) {
    std::unique_lock lock(out_mutex);
    return out_cv.wait_for(lock, std::chrono::seconds(5),
                           [&]() { return units.size() >= count; });
  };
  if (!Check(live_encoder.Configure(Configuration(128, 128), sink),
             "live VideoToolbox session should configure for bitrate update")) {
    return false;
  }
  common::CapturedFrame f1 =
      MakeTestPixelBufferFrame(128, 128, /*iosurface_backed=*/false,
                               /*attach_display_p3=*/false, 10'000);
  if (!Check(live_encoder.Encode(f1, false) && wait_units(1),
             "live VideoToolbox frame 1 encodes")) {
    live_encoder.Stop();
    return false;
  }
  if (!Check(live_encoder.ReconfigureFromQualitySelection({.id = "live15m",
                                                           .width = 128,
                                                           .height = 128,
                                                           .fps = 30,
                                                           .bitrate_bps = 15'000'000}),
             "live VideoToolbox bitrate update applies") ||
      !Check(live_encoder.Configuration().has_value() &&
                 live_encoder.Configuration()->bitrate_bps == 15'000'000,
             "live VideoToolbox Configuration() reflects 15 Mbps")) {
    live_encoder.Stop();
    return false;
  }
  {
    encoder::video_toolbox_detail::ScopedBitratePropertyFailureForTest
        fail_limits(true);
    if (!Check(live_encoder.ReconfigureFromQualitySelection({.id = "live25m-partial-fail",
                                                             .width = 128,
                                                             .height = 128,
                                                             .fps = 30,
                                                             .bitrate_bps = 25'000'000}),
               "partial DataRateLimits failure keeps live VideoToolbox session running") ||
        !Check(live_encoder.Configuration().has_value() &&
                   live_encoder.Configuration()->bitrate_bps == 15'000'000 &&
                   live_encoder.LastError().code ==
                       encoder::VideoToolboxEncoderErrorCode::
                           kEncoderPropertyRejected,
               "partial failure keeps cached 15 Mbps and surfaces property error")) {
      live_encoder.Stop();
      return false;
    }
  }
  // Returning to 15M and retrying 25M after clearing the fault both succeed with no extra IDR.
  if (!Check(live_encoder.ReconfigureFromQualitySelection({.id = "live15m-resync",
                                                           .width = 128,
                                                           .height = 128,
                                                           .fps = 30,
                                                           .bitrate_bps = 15'000'000}),
             "resyncing to 15 Mbps after partial failure succeeds") ||
      !Check(live_encoder.ReconfigureFromQualitySelection({.id = "live25m-retry",
                                                           .width = 128,
                                                           .height = 128,
                                                           .fps = 30,
                                                           .bitrate_bps = 25'000'000}),
             "retrying 25 Mbps after partial failure succeeds") ||
      !Check(live_encoder.Configuration().has_value() &&
                 live_encoder.Configuration()->bitrate_bps == 25'000'000,
             "live VideoToolbox Configuration() reflects recovered 25 Mbps")) {
    live_encoder.Stop();
    return false;
  }
  common::CapturedFrame f2 =
      MakeTestPixelBufferFrame(128, 128, /*iosurface_backed=*/false,
                               /*attach_display_p3=*/false, 50'000);
  const bool f2_ok = live_encoder.Encode(f2, false) && wait_units(2);
  live_encoder.Stop();
  return Check(f2_ok && live_encoder.Statistics().failed_frames == 0 &&
                   !units[1].keyframe,
               "live VideoToolbox continues non-keyframe encoding cleanly after bitrate update and partial-write recovery");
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
                   TestCopyFallbackFailureCleansPendingAndRecovers() &&
                   TestZeroCopyAndFallbackEncodeContract() &&
                   TestAsyncZeroCopyNativePinLifetimeFailureAndStop() &&
                   TestBitrateOnlyReconfigureUpdatesLiveRateAndRecovers()
               ? 0
               : 1;
  }
}
