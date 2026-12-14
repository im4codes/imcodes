#ifndef IMCODES_REMOTE_DESKTOP_COMMON_VALUE_TYPES_H_
#define IMCODES_REMOTE_DESKTOP_COMMON_VALUE_TYPES_H_

#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace imcodes::remote_desktop::common {

using WorkerGeneration = std::uint64_t;
using TopologyRevision = std::uint64_t;
using InputEpoch = std::uint64_t;
using InputSequence = std::uint64_t;

struct PixelSize {
  std::uint32_t width = 0;
  std::uint32_t height = 0;

  [[nodiscard]] bool IsValid() const noexcept;
};

// Whether a frame the browser presented belongs to a display: same aspect ratio
// within one percent. The stream is routinely encoded smaller than the display
// (bitrate ladder, relay caps), so an exact size match rejected every scaled
// frame and input never switched on. One rule for every worker and the web
// client (shared/remote-desktop.ts isRemoteDesktopPresentedFrameCompatible).
[[nodiscard]] bool PresentedFrameCompatibleWithDisplay(PixelSize frame,
                                                       PixelSize display) noexcept;

struct LogicalPoint {
  double x = 0.0;
  double y = 0.0;
};

struct LogicalRect {
  double x = 0.0;
  double y = 0.0;
  double width = 0.0;
  double height = 0.0;

  [[nodiscard]] bool IsValid() const noexcept;
  [[nodiscard]] LogicalPoint MapNormalized(double normalized_x,
                                           double normalized_y) const noexcept;
};

enum class DisplayRotation : std::uint16_t {
  k0 = 0,
  k90 = 90,
  k180 = 180,
  k270 = 270,
};

struct DisplayOperations {
  bool selectable = true;
  bool set_mode = false;
  bool set_scale = false;
};

struct DisplayTopology {
  std::string display_id;
  WorkerGeneration generation = 0;
  PixelSize encoded_pixels;
  LogicalRect logical_input_bounds;
  double scale = 1.0;
  DisplayRotation rotation = DisplayRotation::k0;
  DisplayOperations operations;

  [[nodiscard]] bool IsValid() const noexcept;
};

struct DesktopTopology {
  WorkerGeneration generation = 0;
  TopologyRevision revision = 0;
  std::vector<DisplayTopology> displays;

  [[nodiscard]] bool IsValid() const noexcept;
  [[nodiscard]] const DisplayTopology* FindDisplay(
      const std::string& display_id) const noexcept;
};

enum class ColorPrimaries : std::uint8_t {
  kUnspecified,
  kBt709,
  kDisplayP3,
};

// The first common capture/encoder seam deliberately standardizes on packed
// BGRA. A row stride is part of the frame contract because platform capture
// buffers may pad rows; encoded dimensions alone never authorize an adapter
// to assume width * 4 contiguous bytes.
enum class PixelFormat : std::uint8_t {
  kBgra8888,
  // 4:2:0, video range: a full-resolution luma plane followed by one interleaved
  // Cb/Cr plane at half the width and height. `row_bytes` is the luma stride;
  // the chroma plane starts at `uv_offset` with stride `uv_row_bytes`. Produced
  // only by a capture asked for it (CaptureAdapter::SetPixelFormat); BGRA is the
  // default everywhere.
  kNv12,
};

class FrameStorage {
 public:
  static constexpr std::uint32_t kNativeHandleTagNone = 0;
  // FourCC 'CVPB' for an opaque Apple CoreVideo pixel buffer handle.
  static constexpr std::uint32_t kNativeHandleTagCoreVideoPixelBuffer =
      0x43565042u;

  virtual ~FrameStorage() = default;
  [[nodiscard]] virtual const std::byte* data() const noexcept = 0;
  [[nodiscard]] virtual std::size_t size() const noexcept = 0;

  // Optional platform-neutral opaque native backing handle and 4-byte tag
  // (e.g. an unlocked GPU-surface pixel buffer handle). Must return nullptr /
  // kNativeHandleTagNone whenever zero-copy access is unsafe or the buffer is
  // currently CPU-mapped.
  [[nodiscard]] virtual const void* native_handle() const noexcept {
    return nullptr;
  }
  [[nodiscard]] virtual std::uint32_t native_handle_tag() const noexcept {
    return kNativeHandleTagNone;
  }

  // Scoped borrow for zero-copy consumers so lazy CPU mapping (data()) and
  // GPU handle submission synchronize without exposing platform primitives in
  // common headers. Every non-null return must be paired with ReleaseNativeHandle.
  [[nodiscard]] virtual const void* AcquireNativeHandle() const noexcept {
    return native_handle();
  }
  virtual void ReleaseNativeHandle(const void* /*handle*/) const noexcept {}

  // Returns true when backing storage is valid without forcing a lazy CPU
  // lock/map on GPU zero-copy paths.
  [[nodiscard]] virtual bool has_valid_backing() const noexcept {
    return data() != nullptr;
  }
};

struct CapturedFrame {
  PixelSize encoded_pixels;
  PixelFormat pixel_format = PixelFormat::kBgra8888;
  std::uint32_t row_bytes = 0;
  // kNv12 only: where the interleaved Cb/Cr plane starts in the storage, and its
  // stride. Zero for BGRA.
  std::uint32_t uv_offset = 0;
  std::uint32_t uv_row_bytes = 0;
  std::int64_t capture_time_us = 0;
  ColorPrimaries color_primaries = ColorPrimaries::kUnspecified;
  std::shared_ptr<const FrameStorage> storage;
  // The capture re-delivered the previous picture because nothing on the screen
  // changed (a keep-alive), not a new capture. Lets an encoder tell "the screen
  // has settled" from "still moving". False for every capture that does not say.
  bool repeated_unchanged = false;

  [[nodiscard]] bool IsValid() const noexcept;
  // Validates layout dimensions and strides against an explicit storage byte
  // size without reading or triggering lazy mapping.
  [[nodiscard]] bool HasValidLayoutForSize(
      std::size_t storage_size) const noexcept;
  // Maps CPU backing via storage->data() and re-validates layout against the
  // mapped size (lazy mapping may fail or shrink size). Returns nullptr when
  // unavailable.
  [[nodiscard]] const std::byte* MapCpuBytes() const noexcept;
};

enum class H264Profile : std::uint8_t {
  kConstrainedBaseline,
  kMain,
  kHigh,
};

struct H264AccessUnit {
  std::vector<std::byte> bytes;
  std::int64_t presentation_time_us = 0;
  H264Profile profile = H264Profile::kConstrainedBaseline;
  bool keyframe = false;

  [[nodiscard]] bool IsValid() const noexcept;
};

enum class SessionState : std::uint8_t {
  kIdle,
  kViewing,
  kControlling,
  kTerminal,
};

enum class ReadinessState : std::uint8_t {
  kUnknown,
  kReady,
  kUnavailable,
};

struct CapabilityReadiness {
  ReadinessState capture = ReadinessState::kUnknown;
  ReadinessState encoder = ReadinessState::kUnknown;
  ReadinessState input = ReadinessState::kUnknown;
  ReadinessState clipboard = ReadinessState::kUnknown;
  ReadinessState display = ReadinessState::kUnknown;
  ReadinessState disclosure = ReadinessState::kUnknown;
  ReadinessState graphical_session = ReadinessState::kUnknown;

  [[nodiscard]] bool ViewReady() const noexcept;
  [[nodiscard]] bool ControlReady() const noexcept;
};

enum class TerminalErrorCode : std::uint8_t {
  kNone,
  kCaptureUnavailable,
  kEncoderUnavailable,
  kInputUnavailable,
  kDisclosureUnavailable,
  kGraphicalSessionEnded,
  kAdapterFailure,
  kProtocolViolation,
  kStopped,
};

struct TerminalError {
  TerminalErrorCode code = TerminalErrorCode::kNone;
  std::string detail;

  [[nodiscard]] bool IsTerminal() const noexcept {
    return code != TerminalErrorCode::kNone;
  }
};

}  // namespace imcodes::remote_desktop::common

#endif  // IMCODES_REMOTE_DESKTOP_COMMON_VALUE_TYPES_H_
