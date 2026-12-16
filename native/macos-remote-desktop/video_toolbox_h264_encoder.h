#ifndef IMCODES_MACOS_REMOTE_DESKTOP_VIDEO_TOOLBOX_H264_ENCODER_H_
#define IMCODES_MACOS_REMOTE_DESKTOP_VIDEO_TOOLBOX_H264_ENCODER_H_

#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <span>
#include <string>
#include <vector>

#include "../remote-desktop-common/platform_interfaces.h"
#include "../remote-desktop-common/quality_ladder.h"
#include "reconfigurable_encoder.h"

namespace imcodes::remote_desktop::macos {

enum class VideoToolboxEncoderKind : std::uint8_t {
  kNone,
  kHardware,
  kQualifiedAppleSoftware,
};

enum class VideoToolboxEncoderErrorCode : std::uint8_t {
  kNone,
  kInvalidConfiguration,
  kHardwareUnavailable,
  kSoftwareFallbackUnqualified,
  kEncoderCreationFailed,
  kEncoderPropertyRejected,
  kUnsupportedFrame,
  kCopyLimitExceeded,
  kPixelBufferAllocationFailed,
  kPixelTransferFailed,
  kEncodeFailed,
  kMalformedAccessUnit,
  kAccessUnitTooLarge,
  kStopped,
};

struct VideoToolboxEncoderError {
  VideoToolboxEncoderErrorCode code = VideoToolboxEncoderErrorCode::kNone;
  std::string detail;

  [[nodiscard]] bool IsError() const noexcept {
    return code != VideoToolboxEncoderErrorCode::kNone;
  }
};

// Apple software H.264 fallback is ENABLED and QUALIFIED BY DEFAULT.
//
// It used to default off, and that was wrong in a way real hardware exposed: on
// a Mac Pro 6,1 the hardware probe returns -12903
// (kVTVideoEncoderNotAvailableNow) while a software-only VideoToolbox
// compression session creates successfully and encodes. With the fallback
// defaulted off, cold
// readiness reported encoder=false, the runtime profile resolved to
// `unavailable`, and the host advertised nothing at all -- on a machine that
// could encode perfectly well. Defaulting off did not make anything safer; it
// made a working capability invisible.
//
// What the default does NOT change:
//   * Hardware stays strictly preferred. Readiness answers ready from hardware
//     without consulting software, and Configure only reaches software after a
//     hardware attempt fails.
//   * The software path is still proven, never assumed. Readiness requires
//     AppleSoftwareEncoderAvailable(), which creates and tears down a real
//     software-only VideoToolbox compression session. No session, no
//     readiness.
//   * Opt-out remains explicit and fails closed on EITHER key. Setting
//     allow_apple_software_fallback=false or
//     apple_software_fallback_qualified=false returns kUnavailable and never
//     even attempts a software configure.
//
// Both keys are kept so a release can still disable or de-qualify the fallback
// deliberately; only their defaults changed.
//
// This struct is the single source of that default. The cold readiness probe in
// worker_main and the production session both default-construct it, so the two
// cannot drift apart.
struct VideoToolboxEncoderPolicy {
  bool allow_apple_software_fallback = true;
  bool apple_software_fallback_qualified = true;
};

struct VideoToolboxEncoderLimits {
  std::uint32_t max_pending_frames = 2;
  std::uint32_t max_dimension = 8'192;
  std::size_t max_input_bytes = 128U * 1024U * 1024U;
  std::size_t max_copy_bytes_per_frame = 192U * 1024U * 1024U;
  std::size_t max_access_unit_bytes = 32U * 1024U * 1024U;

  [[nodiscard]] bool IsValid() const noexcept;
};

struct VideoToolboxEncoderStatistics {
  std::uint64_t accepted_frames = 0;
  std::uint64_t emitted_access_units = 0;
  std::uint64_t dropped_backpressure_frames = 0;
  std::uint64_t rejected_invalid_frames = 0;
  std::uint64_t failed_frames = 0;
  std::uint64_t ignored_late_outputs = 0;
  std::uint64_t emitted_access_unit_bytes = 0;
  std::uint32_t pending_frames = 0;
  // Rises fast on a backpressure drop, decays slowly on a frame that keeps
  // up -- see ApplyEncodeBacklogPressure in quality_ladder.h, which
  // Reconfigure() feeds this through so a locally struggling encoder pulls
  // itself down a rung independently of whatever the network estimator
  // currently authorizes. 0 means the encoder is keeping up with capture.
  std::uint32_t backlog_pressure = 0;
  // Latency-first mode: frames dropped because one was already in flight. That
  // is the intended steady state of a capture faster than the encoder (the
  // encoder always starts on the newest frame), so it is counted apart from
  // dropped_backpressure_frames, which stays a fault signal.
  std::uint64_t dropped_by_design_frames = 0;
  // Latency-first mode: extra keyframes forced once a moving picture settled
  // (see static_refresh_policy.h).
  std::uint64_t refresh_keyframes = 0;
  // Latency-first mode only: how many steps the speed governor has taken the
  // output size below what the quality ladder asked for (0 = none).
  std::uint32_t speed_governor_level = 0;
  // Number of accepted frames encoded directly from an unlocked IOSurface
  // native handle (including GPU-only VTPixelTransfer scaling) vs frames that
  // required CopyBgraFrameRows into a staging buffer.
  std::uint64_t zero_copy_frames = 0;
  std::uint64_t copied_frames = 0;
};

using VideoToolboxBackendOutputSink =
    std::function<void(std::uint64_t, common::H264AccessUnit)>;
using VideoToolboxBackendErrorSink =
    std::function<void(std::uint64_t, VideoToolboxEncoderError)>;

// Backend seam intentionally contains no Apple SDK types. Encode receives the
// common BGRA8888 frame contract, including an explicit row stride. Backends
// must issue exactly one output or error callback for every accepted
// submission, including frames flushed by Stop().
class VideoToolboxEncoderBackend {
 public:
  virtual ~VideoToolboxEncoderBackend() = default;

  [[nodiscard]] virtual bool HardwareEncoderAvailable() noexcept = 0;
  [[nodiscard]] virtual bool AppleSoftwareEncoderAvailable() noexcept = 0;
  virtual bool Configure(const common::EncoderConfiguration& configuration,
                         VideoToolboxEncoderKind kind,
                         VideoToolboxBackendOutputSink output_sink,
                         VideoToolboxBackendErrorSink error_sink,
                         const VideoToolboxEncoderLimits& limits,
                         VideoToolboxEncoderError* error) = 0;
  virtual bool Encode(std::uint64_t submission_id,
                      const common::CapturedFrame& frame,
                      bool request_keyframe,
                      VideoToolboxEncoderError* error) = 0;
  // Optional path-reporting overload used by VideoToolboxH264Encoder to track
  // zero_copy_frames vs copied_frames while keeping Encode() compatible with
  // existing test backends.
  virtual bool EncodeWithPath(std::uint64_t submission_id,
                              const common::CapturedFrame& frame,
                              bool request_keyframe,
                              bool* used_zero_copy,
                              VideoToolboxEncoderError* error) {
    if (used_zero_copy != nullptr) {
      *used_zero_copy = false;
    }
    return Encode(submission_id, frame, request_keyframe, error);
  }
  // Dynamically updates the running session bitrate without rebuilding or
  // forcing a keyframe. Backends that only implement Configure()/Encode() may
  // inherit the no-op default.
  virtual bool UpdateBitrate(std::uint32_t bitrate_bps,
                             VideoToolboxEncoderError* error) {
    (void)bitrate_bps;
    (void)error;
    return true;
  }
  virtual void Stop() noexcept = 0;
};

namespace video_toolbox_detail {

// Testable production copy primitive used before VideoToolbox submission. It
// copies visible BGRA bytes row by row, honors both explicit strides, zeroes
// destination padding, and never reads capture padding as image data. The
// returned byte count includes destination padding because those bytes are
// actually written and therefore belong to the per-frame copy budget.
bool CopyBgraFrameRows(const common::CapturedFrame& frame,
                       std::byte* destination,
                       std::size_t destination_row_bytes,
                       std::size_t destination_size,
                       std::uint64_t* copied_bytes,
                       VideoToolboxEncoderError* error);

// Pure, executable AVCC parser used by the Apple callback after it extracts
// format-description parameter sets and a bounded block-buffer payload.
bool ConvertAvccPayloadToAnnexB(
    const std::vector<std::vector<std::byte>>& parameter_sets,
    std::span<const std::byte> avcc,
    std::size_t nal_length_bytes,
    std::size_t max_output_bytes,
    std::vector<std::byte>* annex_b,
    VideoToolboxEncoderError* error);

enum class ZeroCopyFailureModeForTest : std::uint8_t {
  kNone = 0,
  kEncodeSubmit,
  kPixelTransfer,
};

// Thread-local RAII test guard that injects a deterministic failure at the
// exact pixel-transfer or compression-encode call boundary inside the zero-copy
// path so tests can prove real error cleanup, same-frame CopyBgraFrameRows
// fallback, and sticky disable.
class ScopedForceZeroCopySubmitFailureForTest {
 public:
  explicit ScopedForceZeroCopySubmitFailureForTest(
      ZeroCopyFailureModeForTest mode =
          ZeroCopyFailureModeForTest::kEncodeSubmit) noexcept;
  ~ScopedForceZeroCopySubmitFailureForTest();
  ScopedForceZeroCopySubmitFailureForTest(
      const ScopedForceZeroCopySubmitFailureForTest&) = delete;
  ScopedForceZeroCopySubmitFailureForTest& operator=(
      const ScopedForceZeroCopySubmitFailureForTest&) = delete;

 private:
  ZeroCopyFailureModeForTest previous_mode_ =
      ZeroCopyFailureModeForTest::kNone;
};

// Test-only RAII gate that pauses CompressionOutput for zero-copy frames
// before releasing FrameContext::native_pin, allowing deterministic testing of
// async pin lifetime, error status pin release, and Stop() flush.
class ScopedZeroCopyCallbackGateForTest {
 public:
  explicit ScopedZeroCopyCallbackGateForTest(bool fail_callback = false);
  ~ScopedZeroCopyCallbackGateForTest();
  ScopedZeroCopyCallbackGateForTest(const ScopedZeroCopyCallbackGateForTest&) =
      delete;
  ScopedZeroCopyCallbackGateForTest& operator=(
      const ScopedZeroCopyCallbackGateForTest&) = delete;

  bool WaitUntilEntered(std::uint32_t timeout_ms);
  void Release();

 private:
  struct State;
  std::shared_ptr<State> state_;
  std::shared_ptr<State> previous_;
};

// Test-only RAII guard that fails the second bitrate property write
// (kVTCompressionPropertyKey_DataRateLimits) after AverageBitRate succeeds,
// allowing deterministic testing of partial bitrate write rollback and
// unsynchronized cache bypass.
class ScopedBitratePropertyFailureForTest {
 public:
  explicit ScopedBitratePropertyFailureForTest(
      bool fail_data_rate_limits = true) noexcept;
  ~ScopedBitratePropertyFailureForTest();
  ScopedBitratePropertyFailureForTest(
      const ScopedBitratePropertyFailureForTest&) = delete;
  ScopedBitratePropertyFailureForTest& operator=(
      const ScopedBitratePropertyFailureForTest&) = delete;

 private:
  bool previous_ = false;
};

}  // namespace video_toolbox_detail

// The output contract is one complete Annex-B access unit per callback. A
// keyframe access unit includes its current SPS/PPS before VCL NAL units, so it
// can be handed to the pinned libwebrtc bridge without inventing RTP, RTCP,
// pacing or congestion-control behavior in this adapter.
class VideoToolboxH264Encoder final : public ReconfigurableEncoder {
 public:
  explicit VideoToolboxH264Encoder(VideoToolboxEncoderPolicy policy = {},
                                   VideoToolboxEncoderLimits limits = {});
  VideoToolboxH264Encoder(std::unique_ptr<VideoToolboxEncoderBackend> backend,
                          VideoToolboxEncoderPolicy policy = {},
                          VideoToolboxEncoderLimits limits = {});
  ~VideoToolboxH264Encoder() override;

  VideoToolboxH264Encoder(const VideoToolboxH264Encoder&) = delete;
  VideoToolboxH264Encoder& operator=(const VideoToolboxH264Encoder&) = delete;

  [[nodiscard]] common::ReadinessState ProbeReadiness() override;
  // Whether VideoToolbox can create a HARDWARE H.264 session here right now.
  // Opens (and tears down) a tiny real session, so call it once and keep the
  // answer rather than asking per frame.
  [[nodiscard]] bool HardwareEncoderAvailable();
  bool Configure(const common::EncoderConfiguration& configuration,
                 common::H264AccessUnitSink sink) override;
  bool Encode(common::CapturedFrame frame, bool request_keyframe) override;
  void Stop() noexcept override;
  [[nodiscard]] common::EncoderClass ImplementationClass() const noexcept override;
  [[nodiscard]] std::uint64_t DroppedFrames() const noexcept override;

  // Applies the existing common quality ladder. Reconfiguration recreates the
  // VideoToolbox session when needed and forces the first accepted frame to be
  // a keyframe; it never estimates bandwidth itself.
  bool ReconfigureFromQualitySelection(
      const imcodes::rd::QualitySelection& selection) override;

  // Called, outside every encoder lock, after a quality reconfiguration (from
  // the ladder or from the speed governor) has changed the encoded size. Used
  // to make a capture that can scale follow the encoder. Set before use.
  void SetConfigurationObserver(std::function<void()> observer) override;

  [[nodiscard]] VideoToolboxEncoderKind ActiveEncoderKind() const noexcept;
  [[nodiscard]] std::optional<common::EncoderConfiguration> Configuration()
      const override;
  [[nodiscard]] VideoToolboxEncoderError LastError() const;
  [[nodiscard]] VideoToolboxEncoderStatistics Statistics() const;

 private:
  class Impl;
  std::unique_ptr<Impl> impl_;
};

}  // namespace imcodes::remote_desktop::macos

#endif  // IMCODES_MACOS_REMOTE_DESKTOP_VIDEO_TOOLBOX_H264_ENCODER_H_
