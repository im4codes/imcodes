#ifndef IMCODES_REMOTE_DESKTOP_DISPLAY_CAPTURE_H_
#define IMCODES_REMOTE_DESKTOP_DISPLAY_CAPTURE_H_

#include <windows.h>
#include <dxgi1_2.h>

#include "third_party/imcodes_remote_desktop/d3d11_frame_buffer.h"
#include "third_party/imcodes_remote_desktop/worker_policy.h"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include <wrl/client.h>

#include "api/scoped_refptr.h"
#include "api/video/i420_buffer.h"
#include "api/video/video_frame.h"
#include "api/video/video_frame_buffer.h"
#include "api/video/video_broadcaster.h"
#include "pc/video_track_source.h"

struct ID3D11Device;
struct ID3D11DeviceContext;
struct ID3D11Texture2D;
struct IDXGIOutput1;
struct IDXGIOutputDuplication;

namespace imcodes::rd {

class D3D11TexturePool final : public std::enable_shared_from_this<D3D11TexturePool> {
 public:
  static constexpr size_t kMaxPoolSlots = 6;
  static constexpr size_t kUnpooledSlot = static_cast<size_t>(-1);

  struct AcquiredSlot {
    Microsoft::WRL::ComPtr<ID3D11Texture2D> texture;
    size_t slot_index = kUnpooledSlot;
    uint64_t generation = 0;
  };

  AcquiredSlot Acquire(ID3D11Device* device, UINT width, UINT height);
  void ReleaseSlot(size_t slot_index, uint64_t generation);
  size_t PoolSize() const;
  size_t ActiveInUseCount() const;
  bool IsSaturatedForDevice(ID3D11Device* device) const;
  uint64_t Generation() const;

  webrtc::scoped_refptr<webrtc::I420BufferInterface> ReadbackToI420(
      ID3D11Device* device,
      ID3D11DeviceContext* context,
      ID3D11Texture2D* texture,
      int tex_width,
      int tex_height,
      int rotation_degrees);

 private:
  struct Slot {
    Microsoft::WRL::ComPtr<ID3D11Texture2D> texture;
    bool in_use = false;
  };

  mutable std::mutex mutex_;
  Microsoft::WRL::ComPtr<ID3D11Device> device_;
  UINT width_ = 0;
  UINT height_ = 0;
  uint64_t generation_ = 0;
  std::vector<Slot> slots_;

  // Allocated lazily only when CPU I420 fallback (software MFT / unit test)
  // calls ToI420(); never touched on the GPU zero-copy path.
  std::mutex staging_mutex_;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> lazy_staging_;
  Microsoft::WRL::ComPtr<ID3D11Device> lazy_staging_device_;
  UINT lazy_staging_width_ = 0;
  UINT lazy_staging_height_ = 0;
};

class D3D11TextureVideoFrameBuffer : public D3D11TextureBufferInterface {
 public:
  static webrtc::scoped_refptr<D3D11TextureVideoFrameBuffer> Create(
      Microsoft::WRL::ComPtr<ID3D11Device> device,
      Microsoft::WRL::ComPtr<ID3D11DeviceContext> context,
      Microsoft::WRL::ComPtr<ID3D11Texture2D> texture,
      int tex_width,
      int tex_height,
      int rotation_degrees,
      std::shared_ptr<D3D11TexturePool> pool = nullptr,
      size_t slot_index = D3D11TexturePool::kUnpooledSlot,
      uint64_t pool_generation = 0);

  Type type() const override { return Type::kNative; }
  std::string storage_representation() const override {
    return std::string(kD3D11TextureBufferStorageTag);
  }
  int width() const override;
  int height() const override;
  webrtc::scoped_refptr<webrtc::I420BufferInterface> ToI420() override;

  ID3D11Device* d3d11_device() const noexcept override { return device_.Get(); }
  ID3D11DeviceContext* d3d11_context() const noexcept override {
    return context_.Get();
  }
  ID3D11Texture2D* d3d11_texture() const noexcept override {
    return texture_.Get();
  }
  int texture_width() const noexcept override { return tex_width_; }
  int texture_height() const noexcept override { return tex_height_; }
  int rotation_degrees() const noexcept override { return rotation_degrees_; }

 protected:
  D3D11TextureVideoFrameBuffer(
      Microsoft::WRL::ComPtr<ID3D11Device> device,
      Microsoft::WRL::ComPtr<ID3D11DeviceContext> context,
      Microsoft::WRL::ComPtr<ID3D11Texture2D> texture,
      int tex_width,
      int tex_height,
      int rotation_degrees,
      std::shared_ptr<D3D11TexturePool> pool,
      size_t slot_index,
      uint64_t pool_generation);
  ~D3D11TextureVideoFrameBuffer() override;

 private:
  Microsoft::WRL::ComPtr<ID3D11Device> device_;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> context_;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> texture_;
  const int tex_width_;
  const int tex_height_;
  const int rotation_degrees_;
  std::shared_ptr<D3D11TexturePool> pool_;
  const size_t slot_index_;
  const uint64_t pool_generation_;

  std::mutex i420_mutex_;
  webrtc::scoped_refptr<webrtc::I420BufferInterface> cached_i420_;
};

struct DisplayInfo {
  std::string id;
  std::string label;
  std::wstring device_name;
  RECT desktop_rect{};
  int width = 0;
  int height = 0;
  int rotation_degrees = 0;
  double dpi_scale = 1.0;
  bool primary = false;
  bool available = true;
  // Set only for the exact in-box IM.codes IDD adapter identity. This is not
  // inferred from a vendor/GPU name and therefore cannot select an unrelated
  // third-party virtual-display adapter.
  bool imcodes_virtual = false;
  // Set for verified same-user local external display sources backed by a
  // named DXGI shared texture and a same-user Named Pipe input channel.
  bool external_source = false;
  std::string external_source_id;
  uint32_t external_pid = 0;
  bool external_use_keyed_mutex = true;
  LUID adapter_luid{};
  UINT output_index = 0;
  /**
   * The resolutions this driver reports, largest first and deduplicated across
   * refresh rates. A GPU with no monitor attached often offers exactly one, so
   * a fixed menu of common sizes leaves the operator clicking entries that can
   * never apply.
   */
  std::vector<DisplayMode> modes;
};

enum class ExternalCaptureWaitAction {
  kCheckStopOnly,
  kWaitFrameEvent,
  kSleepRetry,
};

// Pure state machine used by ExternalCaptureLoop to grab the initial frame
// immediately after opening a new shared texture without blocking on
// frame_event, while keeping retries rate-limited until the first broadcast.
class ExternalInitialFrameController {
 public:
  [[nodiscard]] bool needs_initial_frame() const noexcept {
    return needs_initial_frame_;
  }

  void OnTextureOpened() noexcept { needs_initial_frame_ = true; }
  void OnReset() noexcept { needs_initial_frame_ = false; }
  void OnFrameBroadcast() noexcept { needs_initial_frame_ = false; }

  [[nodiscard]] ExternalCaptureWaitAction NextPreAcquireWait(
      bool has_frame_event) const noexcept {
    if (needs_initial_frame_) {
      return ExternalCaptureWaitAction::kCheckStopOnly;
    }
    return has_frame_event ? ExternalCaptureWaitAction::kWaitFrameEvent
                           : ExternalCaptureWaitAction::kSleepRetry;
  }

  [[nodiscard]] bool ShouldSleepAfterFailure() const noexcept {
    return needs_initial_frame_;
  }

 private:
  bool needs_initial_frame_ = false;
};

std::vector<DisplayInfo> EnumerateDisplays();
std::string DisplaySourceKey(const DisplayInfo& display);
// Windows exposes per-source DPI through DisplayConfig device-info packets.
// The packet ids remain undocumented, so this helper validates every size,
// source identity and supported scale before applying a change and otherwise
// fails closed without changing the display.
bool SetDisplayDpiScale(const DisplayInfo& display, int percent);

enum class CursorSnapshotSource { kNone, kNative, kDxgi };

struct CursorSnapshot {
  bool available = false;
  POINT position{};
  HCURSOR handle = nullptr;
  DWORD flags = 0;
};

// Prefer the live USER32 cursor whenever it is available. Some display
// drivers stop advancing Desktop Duplication's cached pointer position after
// a synthesized click even though SetCursorPos continues to move the real
// cursor. The native snapshot is authoritative; DXGI remains a fallback for
// desktops where USER32 cannot expose one.
CursorSnapshotSource SelectCursorSnapshotSource(bool native_available,
                                                bool dxgi_available);
bool CursorSnapshotChanged(const CursorSnapshot& previous,
                           const CursorSnapshot& current);

enum class CaptureFallback {
  kNone,
  // DXGI can hold a duplication open yet never present a first frame: the
  // sign-in desktop does it, and so does an idle desktop on a machine with no
  // monitor attached (AcquireNextFrame returns DXGI_ERROR_WAIT_TIMEOUT
  // forever). GDI still reads those desktops. Engaged only after DXGI has
  // failed to produce any frame at all, and never persisted to disk.
  kDesktopGdi,
};

// DXGI Desktop Duplication capture source. Capture is copied GPU-to-GPU inside
// VRAM into a bounded D3D11 texture pool and delivered as D3D11 native buffers
// (`Type::kNative`) with lazy `ToI420()` readback for fallback consumers. When
// DXGI never presents a first frame at all, capture falls back to an in-memory
// GDI read of the same desktop rather than stalling the session. It never calls
// the Computer Use screenshot path and never emits still-image application
// data.
class DxgiDesktopSource : public webrtc::VideoTrackSource {
 public:
  static webrtc::scoped_refptr<DxgiDesktopSource> Create(
      const DisplayInfo& display,
      CaptureFallback fallback = CaptureFallback::kNone);

  void Start();
  void Stop();
  void SetTargetFps(int fps);
  /**
   * Ask the capture thread to move to a named desktop. Windows switches
   * desktops when a session locks or a user signs in, and a locked session
   * refuses screen reads from the user's own desktop, so capture and input can
   * legitimately sit on different ones. Applied on the capture thread so no
   * lock is held across the switch; an empty name means the input desktop.
   */
  void RequestDesktopRebind(const std::wstring& desktop_name);

  /**
   * The desktop this source is actually reading, empty until the first bind
   * succeeds. The caller must never assume a requested rebind took effect: a
   * desktop switch can refuse the open for as long as Windows is mid-flight,
   * and a source left on the desktop it was already on captures nothing.
   */
  std::wstring BoundDesktop() const;
  // A headless console placeholder can enumerate successfully while DXGI
  // waits forever for its first presented frame. Keep that state out of the
  // WebRTC session with one bounded admission wait.
  bool WaitForFirstFrame(std::chrono::milliseconds timeout);
  bool RequestImmediateFrame() noexcept;
  const DisplayInfo& display() const { return display_; }
  uint64_t captured_frames() const { return captured_frames_.load(); }
  uint64_t dropped_frames() const { return dropped_frames_.load(); }
  uint64_t dirty_regions() const { return dirty_regions_.load(); }
  uint64_t move_regions() const { return move_regions_.load(); }
  uint64_t pointer_updates() const { return pointer_updates_.load(); }
  uint64_t gdi_attempts() const { return gdi_attempts_.load(); }
  uint64_t native_dxgi_frames() const { return native_dxgi_frames_.load(); }
  DWORD gdi_last_error() const { return gdi_last_error_.load(); }
  bool gdi_active() const { return gdi_active_diag_.load(); }
  uint64_t duplication_resets() const { return duplication_resets_.load(); }
  uint64_t capture_failures() const { return capture_failures_.load(); }
  int32_t last_dxgi_hr() const { return last_dxgi_hr_.load(); }
  bool protected_content_masked() const {
    return protected_content_masked_.load();
  }

  /**
   * Management-privacy shield. While engaged, BroadcastFrame() substitutes a
   * locally generated opaque frame for every captured one, so no real desktop
   * pixel can reach any route while the owner types a secret.
   *
   * The gate lives at the single broadcast chokepoint rather than at each
   * capture path: DXGI, the GDI fallback and any future source all funnel
   * through BroadcastFrame(), so a new capture path cannot forget to honour it.
   *
   * `shield_generation()` advances on every broadcast, shielded or not. END is
   * only allowed to restore once a generation captured strictly AFTER secret
   * cleanup has been broadcast, which a cached pre-end frame cannot satisfy.
   */
  void EngagePrivacyShield();
  void ReleasePrivacyShield();
  bool privacy_shielded() const { return privacy_shielded_.load(); }
  uint64_t shield_generation() const { return shield_generation_.load(); }
  void BroadcastBufferForTest(
      const webrtc::scoped_refptr<webrtc::VideoFrameBuffer>& buffer) {
    BroadcastFrame(buffer);
  }
  void StoreLastFrameForTest(
      const webrtc::scoped_refptr<webrtc::VideoFrameBuffer>& buffer) {
    std::lock_guard<std::recursive_mutex> lock(broadcast_mutex_);
    last_frame_ = buffer;
    if (buffer) {
      last_shield_width_ = buffer->width();
      last_shield_height_ = buffer->height();
    }
    last_broadcast_us_ = 0;
  }
  bool ReuseLastFrameAfterWaitForTest() {
    return ReuseLastFrameAfterWait();
  }

  static bool EnableMultithreadProtectionForContext(
      ID3D11DeviceContext* context) noexcept {
    return EnsureD3D11MultithreadProtected(context);
  }
  void SetDuplicationStateForTest(
      Microsoft::WRL::ComPtr<ID3D11Device> device,
      Microsoft::WRL::ComPtr<ID3D11DeviceContext> context,
      Microsoft::WRL::ComPtr<IDXGIOutputDuplication> duplication,
      bool refresh_multithread_from_context = true) {
    device_ = std::move(device);
    context_ = std::move(context);
    duplication_ = std::move(duplication);
    duplication_multithread_protected_ =
        refresh_multithread_from_context
            ? EnsureD3D11MultithreadProtected(context_.Get())
            : false;
  }
  bool CaptureOneForTest(
      CaptureWaitPolicy wait_policy = CaptureWaitPolicy::kReuseLastFrame) {
    last_capture_waited_ = false;
    last_capture_saturated_ = false;
    return CaptureOne(wait_policy);
  }
  bool last_capture_saturated() const { return last_capture_saturated_; }
  bool duplication_multithread_protected() const {
    return duplication_multithread_protected_;
  }
  size_t TexturePoolInUseCountForTest() const {
    return texture_pool_ ? texture_pool_->ActiveInUseCount() : 0;
  }
  void ReleaseLastFrameForTest() {
    std::lock_guard<std::recursive_mutex> lock(broadcast_mutex_);
    last_frame_ = nullptr;
  }
  void AgeLastBroadcastForTest() {
    std::lock_guard<std::recursive_mutex> lock(broadcast_mutex_);
    last_broadcast_us_ = 0;
  }

  bool is_screencast() const override { return true; }

 private:
  std::atomic<bool> privacy_shielded_{false};
  std::atomic<uint64_t> shield_generation_{0};
  /** Reused opaque buffer; allocated once so shielding cannot fail on memory. */
  webrtc::scoped_refptr<webrtc::I420Buffer> privacy_buffer_;

 public:

 protected:
  DxgiDesktopSource(DisplayInfo display, CaptureFallback fallback);
  ~DxgiDesktopSource() override;
  webrtc::VideoSourceInterface<webrtc::VideoFrame>* source() override {
    return &broadcaster_;
  }

 private:
  bool InitializeDuplication();
  void ResetDuplication();
  void CaptureLoop();
  void ExternalCaptureLoop();
  bool CaptureOne(
      CaptureWaitPolicy wait_policy = CaptureWaitPolicy::kReuseLastFrame);
  bool ReuseLastFrameAfterWait();
  bool CaptureDesktopGdi();
  webrtc::scoped_refptr<webrtc::I420Buffer> PrivacyFrame(int width, int height);
  bool BindCaptureThreadToRequestedDesktop();
  bool BroadcastBgraFrame(int width, int height);
  void BroadcastFrame(
      const webrtc::scoped_refptr<webrtc::VideoFrameBuffer>& frame);
  void StoreAndBroadcastFrame(
      const webrtc::scoped_refptr<webrtc::VideoFrameBuffer>& frame);
  bool ConsumeFrameMetadata(const DXGI_OUTDUPL_FRAME_INFO& frame_info);
  bool EnsureCursorSurface(int width, int height);
  void CompositeCursor(uint8_t* bgra, int stride, int width, int height);
  void CompositeDxgiCursor(uint8_t* bgra, int stride, int width, int height);

  const DisplayInfo display_;
  const CaptureFallback fallback_;
  webrtc::VideoBroadcaster broadcaster_;
  std::mutex state_mutex_;
  std::atomic<bool> running_{false};
  HANDLE external_stop_event_ = nullptr;
  std::atomic<int> target_fps_{30};
  std::thread capture_thread_;
  std::mutex first_frame_mutex_;
  std::condition_variable first_frame_condition_;
  std::recursive_mutex broadcast_mutex_;
  std::atomic<uint64_t> captured_frames_{0};
  std::atomic<uint64_t> dropped_frames_{0};
  std::atomic<uint64_t> dirty_regions_{0};
  std::atomic<uint64_t> move_regions_{0};
  std::atomic<uint64_t> pointer_updates_{0};
  std::atomic<bool> desktop_rebind_requested_{true};
  mutable std::mutex desktop_request_mutex_;
  std::wstring requested_desktop_;
  std::wstring bound_desktop_name_;
  HDESK bound_desktop_ = nullptr;
  std::atomic<uint64_t> gdi_attempts_{0};
  std::atomic<uint64_t> native_dxgi_frames_{0};
  std::atomic<DWORD> gdi_last_error_{ERROR_SUCCESS};
  std::atomic<bool> gdi_active_diag_{false};
  std::atomic<uint64_t> duplication_resets_{0};
  std::atomic<uint64_t> capture_failures_{0};
  std::atomic<int32_t> last_dxgi_hr_{S_OK};
  std::atomic<bool> protected_content_masked_{false};
  int consecutive_failures_ = 0;
  int first_frame_waits_ = 0;
  int gdi_dxgi_retry_ticks_ = 0;
  int gdi_dxgi_probe_ticks_remaining_ = 0;
  bool gdi_active_ = false;
  bool last_capture_waited_ = false;
  bool last_capture_saturated_ = false;
  bool has_dxgi_desktop_frame_ = false;
  bool duplication_multithread_protected_ = false;

  Microsoft::WRL::ComPtr<ID3D11Device> device_;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> context_;
  Microsoft::WRL::ComPtr<IDXGIOutputDuplication> duplication_;
  std::shared_ptr<D3D11TexturePool> texture_pool_;
  UINT surface_width_ = 0;
  UINT surface_height_ = 0;
  std::vector<uint8_t> frame_metadata_;
  std::vector<uint8_t> pointer_shape_;
  DXGI_OUTDUPL_POINTER_SHAPE_INFO pointer_shape_info_{};
  POINT pointer_position_{};
  bool pointer_shape_valid_ = false;
  bool pointer_position_known_ = false;
  bool pointer_visible_ = false;
  CursorSnapshot last_cursor_snapshot_{};
  webrtc::scoped_refptr<webrtc::VideoFrameBuffer> last_frame_;
  int64_t last_broadcast_us_ = 0;
  int last_shield_width_ = 0;
  int last_shield_height_ = 0;

  HDC cursor_dc_ = nullptr;
  HBITMAP cursor_bitmap_ = nullptr;
  HGDIOBJ cursor_old_bitmap_ = nullptr;
  uint8_t* cursor_bits_ = nullptr;
  int cursor_width_ = 0;
  int cursor_height_ = 0;
};

}  // namespace imcodes::rd

#endif  // IMCODES_REMOTE_DESKTOP_DISPLAY_CAPTURE_H_
