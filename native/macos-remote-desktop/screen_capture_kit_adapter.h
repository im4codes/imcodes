#ifndef IMCODES_MACOS_REMOTE_DESKTOP_SCREEN_CAPTURE_KIT_ADAPTER_H_
#define IMCODES_MACOS_REMOTE_DESKTOP_SCREEN_CAPTURE_KIT_ADAPTER_H_

#include <atomic>
#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "../remote-desktop-common/audio_loopback_buffer.h"
#include "../remote-desktop-common/platform_interfaces.h"

namespace imcodes::remote_desktop::macos {

// Connects this process to the window server, once, before any display query.
// On macOS 12 a process whose FIRST window-server call is a display-state
// query (CGDisplayRotation) deadlocks inside SkyLight's lazy initialisation:
// the query holds the display-state lock while initialising, and the
// initialisation waits for that same lock. The worker's main thread hung there
// on every connect to a macOS 12.7 Mac, never read the node's messages, and
// every session ended worker_failed. CGMainDisplayID() initialises SkyLight
// without holding that lock.
void EnsureWindowServerConnection();

enum class CaptureErrorCode : std::uint8_t {
  kNone,
  kPermissionDenied,
  kEnumerationTimedOut,
  kEnumerationFailed,
  kNoPresentableDisplay,
  kInvalidDisplay,
  kStreamStartFailed,
  kFirstFrameTimedOut,
  kStreamStopped,
  kInvalidFrame,
};

struct CaptureError {
  CaptureErrorCode code = CaptureErrorCode::kNone;
  std::string detail;

  [[nodiscard]] bool IsError() const noexcept {
    return code != CaptureErrorCode::kNone;
  }
};

struct ScreenCaptureKitLimits {
  std::uint32_t enumeration_timeout_ms = 3'000;
  std::uint32_t stream_start_timeout_ms = 3'000;
  std::uint32_t first_frame_timeout_ms = 3'000;
  std::uint32_t stream_stop_timeout_ms = 2'000;
  std::uint32_t frame_rate = 30;
  std::uint32_t max_displays = 16;
  std::uint32_t max_pending_frames = 2;

  [[nodiscard]] bool IsValid() const noexcept;
};

struct ScreenCaptureKitStatistics {
  std::uint64_t accepted_frames = 0;
  std::uint64_t dropped_backpressure_frames = 0;
  std::uint64_t rejected_invalid_frames = 0;
  std::uint64_t ignored_late_frames = 0;
  std::uint32_t pending_frames = 0;
};

// Backend-facing display data deliberately contains no Apple SDK types. This
// keeps ScreenCaptureKit, CoreGraphics and Objective-C ownership out of the
// common/native public headers and gives native tests a deterministic seam.
struct ScreenCaptureKitBackendDisplay {
  std::uint32_t native_display_id = 0;
  common::PixelSize encoded_pixels;
  common::LogicalRect logical_input_bounds;
  double scale = 1.0;
  common::DisplayRotation rotation = common::DisplayRotation::k0;
  bool cursor_supported = true;
};

struct ScreenCaptureKitStreamConfiguration {
  std::uint32_t native_display_id = 0;
  common::PixelSize encoded_pixels;
  std::uint32_t display_lookup_timeout_ms = 3'000;
  std::uint32_t frame_rate = 30;
  std::uint32_t max_pending_frames = 2;
  // Hide the host OS cursor from captured video by default (matching Windows
  // and Linux so the viewer renders its own cursor without lag/duplication).
  bool show_cursor = false;
  bool capture_audio = false;
  std::shared_ptr<imcodes::rd::AudioLoopbackBuffer> audio_buffer;
  // Per-stream delivery gate owned by the adapter; only the currently active
  // stream has an open gate so warming-up or superseded streams cannot write PCM.
  std::shared_ptr<std::atomic<bool>> audio_gate;
  // What the stream delivers. Only a backend that reports
  // SupportsPixelFormat(format) is asked for anything but BGRA.
  common::PixelFormat pixel_format = common::PixelFormat::kBgra8888;
};

using ScreenCaptureKitBackendFrameSink =
    std::function<void(common::CapturedFrame)>;
using ScreenCaptureKitBackendErrorSink = std::function<void(CaptureError)>;

// Normalizes CoreAudio LinearPCM buffers (planar or interleaved Float32 / Int16)
// into 48kHz stereo Int16 frames inside `buffer` (no-op if disabled/invalid).
void PushCoreAudioPcmToLoopbackBuffer(imcodes::rd::AudioLoopbackBuffer& buffer,
                                      std::uint32_t sample_rate,
                                      std::uint32_t channels_per_frame,
                                      std::uint32_t bits_per_channel,
                                      std::uint32_t format_flags,
                                      std::size_t frame_count,
                                      std::size_t buffer_count,
                                      const void* const* buffer_ptrs,
                                      const std::size_t* buffer_sizes);

// Same conversion as PushCoreAudioPcmToLoopbackBuffer, gated atomically by an
// optional per-stream delivery gate (`audio_gate == nullptr || *audio_gate`).
bool PushCoreAudioPcmToLoopbackBufferIfAllowed(
    imcodes::rd::AudioLoopbackBuffer& buffer,
    const std::atomic<bool>* audio_gate,
    std::uint32_t sample_rate,
    std::uint32_t channels_per_frame,
    std::uint32_t bits_per_channel,
    std::uint32_t format_flags,
    std::size_t frame_count,
    std::size_t buffer_count,
    const void* const* buffer_ptrs,
    const std::size_t* buffer_sizes);

class ScreenCaptureKitBackendStream {
 public:
  virtual ~ScreenCaptureKitBackendStream() = default;
  virtual bool Start(std::uint32_t timeout_ms, std::string* error) = 0;
  virtual bool WaitForFirstFrame(std::uint32_t timeout_ms,
                                 std::string* error) = 0;
  virtual void Stop(std::uint32_t timeout_ms) noexcept = 0;
  // Backends without audio capture (CGDisplayStream, macOS 12) inherit false.
  [[nodiscard]] virtual bool SupportsAudio() const noexcept { return false; }
  virtual bool SetAudioEnabled(bool /*enabled*/) noexcept { return false; }
  virtual void SetAudioEnabledAsync(
      bool enabled,
      std::function<void(bool)> completion) noexcept {
    if (completion) {
      completion(SetAudioEnabled(enabled));
    }
  }
};

class ScreenCaptureKitBackend {
 public:
  virtual ~ScreenCaptureKitBackend() = default;
  [[nodiscard]] virtual bool SupportsAudio() const noexcept { return false; }
  // True when streams this backend creates deliver frames at the size named in
  // ScreenCaptureKitStreamConfiguration::encoded_pixels (the capture API scales
  // in the compositor/GPU), so the output size can be chosen per stream.
  // False (the default) means the stream always delivers the display's native
  // size and encoded_pixels only names it.
  [[nodiscard]] virtual bool SupportsOutputSize() const noexcept {
    return false;
  }
  // True when streams this backend creates can deliver `format`. BGRA is always
  // available; a backend that converts in the compositor/GPU can offer more.
  [[nodiscard]] virtual bool SupportsPixelFormat(
      common::PixelFormat format) const noexcept {
    return format == common::PixelFormat::kBgra8888;
  }
  [[nodiscard]] virtual common::ReadinessState ProbeReadiness() noexcept = 0;
  virtual bool EnumerateDisplays(
      std::uint32_t timeout_ms,
      std::uint32_t max_displays,
      std::vector<ScreenCaptureKitBackendDisplay>* displays,
      CaptureError* error) = 0;
  virtual std::unique_ptr<ScreenCaptureKitBackendStream> CreateStream(
      const ScreenCaptureKitStreamConfiguration& configuration,
      ScreenCaptureKitBackendFrameSink frame_sink,
      ScreenCaptureKitBackendErrorSink error_sink,
      CaptureError* error) = 0;
};

/**
 * Creates the real ScreenCaptureKit backend.
 *
 * Exposed alongside `CreateCgDisplayStreamBackend` so the LaunchAgent
 * composition names the backend it wants explicitly. That matters at the login
 * window: which backend can see that surface depends on the running release,
 * and a caller that silently inherited a default would be making that decision
 * by omission.
 */
[[nodiscard]] std::unique_ptr<ScreenCaptureKitBackend>
CreateAppleScreenCaptureKitBackend();

// Implements the common capture/display interfaces for one active graphical
// user's ScreenCaptureKit session. It probes but never requests TCC access;
// permission onboarding remains an explicit local-product responsibility.
class ScreenCaptureKitAdapter final : public common::CaptureAdapter,
                                      public common::DisplayAdapter {
 public:
  explicit ScreenCaptureKitAdapter(
      common::WorkerGeneration worker_generation,
      ScreenCaptureKitLimits limits = {});
  ScreenCaptureKitAdapter(common::WorkerGeneration worker_generation,
                          std::unique_ptr<ScreenCaptureKitBackend> backend,
                          ScreenCaptureKitLimits limits = {});
  ~ScreenCaptureKitAdapter() override;

  ScreenCaptureKitAdapter(const ScreenCaptureKitAdapter&) = delete;
  ScreenCaptureKitAdapter& operator=(const ScreenCaptureKitAdapter&) = delete;

  [[nodiscard]] common::ReadinessState ProbeReadiness() override;
  [[nodiscard]] std::optional<common::DesktopTopology> EnumerateTopology()
      override;
  bool SelectDisplay(std::string_view display_id) override;
  bool SetMode(std::string_view display_id, common::PixelSize pixels) override;
  bool SetScale(std::string_view display_id, double scale) override;

  bool Start(const common::DisplayTopology& display,
             common::CapturedFrameSink sink) override;
  void Stop() noexcept override;

  // Output-size capture (see common::CaptureAdapter). Only a backend that
  // reports SupportsOutputSize() takes part; ScreenCaptureKit does not, so on
  // every path that uses it these are the no-ops of the base class.
  [[nodiscard]] bool SupportsOutputSize() const noexcept override;
  bool SetOutputSize(common::PixelSize size) override;
  [[nodiscard]] std::optional<common::PixelSize> OutputSize()
      const noexcept override;
  bool SetFrameRate(std::uint32_t frame_rate) override;

  // The delivered pixel format (see common::CaptureAdapter::SetPixelFormat).
  // Only before Start(): a running stream's format does not change. A backend
  // without the format keeps delivering BGRA and this returns false.
  bool SetPixelFormat(common::PixelFormat format) override;

  [[nodiscard]] bool SupportsAudio() const noexcept;
  void SetAudioBuffer(std::shared_ptr<imcodes::rd::AudioLoopbackBuffer> buffer);
  void SetAudioEnabledAsync(
      bool enabled,
      std::function<void(bool active_enabled)> completion) noexcept;
  void SetAudioCompletionPreEnqueueHookForTest(std::function<void()> hook);
  void SetSinkCallbackHookForTest(std::function<void()> hook);

  [[nodiscard]] bool CursorCaptureSupported(
      std::string_view display_id) const noexcept;
  [[nodiscard]] CaptureError LastError() const;
  [[nodiscard]] ScreenCaptureKitStatistics Statistics() const;

 private:
  class Impl;
  std::unique_ptr<Impl> impl_;
};

namespace screen_capture_kit_detail {

struct NativeFrameStorageForTest {
  std::shared_ptr<const common::FrameStorage> storage;
  std::function<std::uint32_t()> active_native_pin_count;
};

// Test seam for wrapping an opaque platform backing buffer in the production
// lazy-locked FrameStorage implementation without exposing Apple SDK types or
// requiring RTTI.
[[nodiscard]] std::shared_ptr<const common::FrameStorage>
CreateNativeFrameStorageForTest(const void* opaque_buffer);

[[nodiscard]] NativeFrameStorageForTest
CreateNativeFrameStorageWithPinProbeForTest(const void* opaque_buffer);

}  // namespace screen_capture_kit_detail

}  // namespace imcodes::remote_desktop::macos

#endif  // IMCODES_MACOS_REMOTE_DESKTOP_SCREEN_CAPTURE_KIT_ADAPTER_H_
