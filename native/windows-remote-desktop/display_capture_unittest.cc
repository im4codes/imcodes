#include "third_party/imcodes_remote_desktop/display_capture.h"

#include <d3d11.h>
#include <d3d11_4.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cwchar>
#include <iomanip>
#include <iterator>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#include "test/gtest.h"

namespace imcodes::rd {
namespace {

bool InventoryEnabled() {
  wchar_t value[8] = {};
  const DWORD length = GetEnvironmentVariableW(
      L"IMCODES_RUN_DISPLAY_INVENTORY", value, std::size(value));
  return (length > 0 && length < std::size(value) && value[0] == L'1') ||
         std::wcsstr(GetCommandLineW(), L"--imcodes-display-inventory") !=
             nullptr;
}

bool CaptureLivenessEnabled() {
  wchar_t value[8] = {};
  const DWORD length = GetEnvironmentVariableW(
      L"IMCODES_RUN_DISPLAY_CAPTURE_LIVENESS", value, std::size(value));
  return length > 0 && length < std::size(value) && value[0] == L'1';
}

bool RequireImcodesVirtualDisplay() {
  wchar_t value[8] = {};
  const DWORD length = GetEnvironmentVariableW(
      L"IMCODES_TEST_IMCODES_VIRTUAL_DISPLAY", value, std::size(value));
  return length > 0 && length < std::size(value) && value[0] == L'1';
}

class MetadataOnlyFrameSink final
    : public webrtc::VideoSinkInterface<webrtc::VideoFrame> {
 public:
  void OnFrame(const webrtc::VideoFrame& frame) override {
    width_ = frame.width();
    height_ = frame.height();
    last_buffer_type_ = static_cast<int>(frame.video_frame_buffer()->type());
    last_storage_ = frame.video_frame_buffer()->storage_representation();
    frames_++;
  }

  uint64_t frames() const { return frames_.load(); }
  int width() const { return width_.load(); }
  int height() const { return height_.load(); }
  int last_buffer_type() const { return last_buffer_type_.load(); }
  std::string last_storage() const { return last_storage_; }

 private:
  std::atomic<uint64_t> frames_{0};
  std::atomic<int> width_{0};
  std::atomic<int> height_{0};
  std::atomic<int> last_buffer_type_{-1};
  std::string last_storage_;
};

bool CreateTestD3D11Device(Microsoft::WRL::ComPtr<ID3D11Device>* out_device,
                           Microsoft::WRL::ComPtr<ID3D11DeviceContext>* out_ctx) {
  const D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1,
                                      D3D_FEATURE_LEVEL_11_0,
                                      D3D_FEATURE_LEVEL_10_1,
                                      D3D_FEATURE_LEVEL_10_0};
  D3D_FEATURE_LEVEL selected{};
  UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
  for (D3D_DRIVER_TYPE type :
       {D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP}) {
    if (SUCCEEDED(D3D11CreateDevice(nullptr, type, nullptr, flags, levels,
                                    ARRAYSIZE(levels), D3D11_SDK_VERSION,
                                    out_device->ReleaseAndGetAddressOf(),
                                    &selected,
                                    out_ctx->ReleaseAndGetAddressOf()))) {
      Microsoft::WRL::ComPtr<ID3D11Multithread> mt;
      if (SUCCEEDED((*out_device).As(&mt)) && mt) {
        mt->SetMultithreadProtected(TRUE);
      }
      return true;
    }
  }
  return false;
}

Microsoft::WRL::ComPtr<ID3D11Texture2D> CreateSolidTestBgraTexture(
    ID3D11Device* device,
    UINT width,
    UINT height,
    uint8_t b,
    uint8_t g,
    uint8_t r) {
  D3D11_TEXTURE2D_DESC desc{};
  desc.Width = width;
  desc.Height = height;
  desc.MipLevels = 1;
  desc.ArraySize = 1;
  desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
  desc.SampleDesc.Count = 1;
  desc.Usage = D3D11_USAGE_DEFAULT;
  desc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
  std::vector<uint8_t> pixels(static_cast<size_t>(width) * height * 4);
  for (size_t i = 0; i < pixels.size(); i += 4) {
    pixels[i] = b;
    pixels[i + 1] = g;
    pixels[i + 2] = r;
    pixels[i + 3] = 255;
  }
  D3D11_SUBRESOURCE_DATA init{};
  init.pSysMem = pixels.data();
  init.SysMemPitch = width * 4;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> texture;
  if (FAILED(device->CreateTexture2D(&desc, &init, &texture))) return nullptr;
  return texture;
}

std::string UserObjectName(HANDLE object) {
  wchar_t value[256] = {};
  DWORD required = 0;
  if (!object || !GetUserObjectInformationW(object, UOI_NAME, value,
                                             sizeof(value), &required)) {
    return "unavailable";
  }
  std::string result;
  for (const wchar_t character : value) {
    if (character == L'\0') break;
    result.push_back(character <= 0x7f ? static_cast<char>(character) : '?');
  }
  return result.empty() ? "unavailable" : result;
}

class BoundedDesktopStimulus final {
 public:
  explicit BoundedDesktopStimulus(const RECT& bounds)
      : origin_x_(bounds.left + 8), origin_y_(bounds.top + 8) {
    window_ = CreateWindowExW(
        WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE, L"STATIC", L"",
        WS_POPUP | WS_VISIBLE, origin_x_, origin_y_, 48, 48, nullptr, nullptr,
        GetModuleHandleW(nullptr), nullptr);
    if (window_) {
      ShowWindow(window_, SW_SHOWNOACTIVATE);
      UpdateWindow(window_);
    }
  }

  ~BoundedDesktopStimulus() {
    if (window_) DestroyWindow(window_);
  }

  bool created() const { return window_ != nullptr; }

  void Move(int offset) {
    if (!window_) return;
    SetWindowPos(window_, HWND_TOPMOST, origin_x_ + offset, origin_y_, 48, 48,
                 SWP_NOACTIVATE | SWP_SHOWWINDOW);
    RedrawWindow(window_, nullptr, nullptr,
                 RDW_INVALIDATE | RDW_UPDATENOW | RDW_ALLCHILDREN);
    GdiFlush();
  }

 private:
  HWND window_ = nullptr;
  int origin_x_ = 0;
  int origin_y_ = 0;
};

TEST(DisplayCaptureTest, PrefersLiveNativeCursorOverCachedDxgiPosition) {
  EXPECT_EQ(SelectCursorSnapshotSource(true, true),
            CursorSnapshotSource::kNative);
  EXPECT_EQ(SelectCursorSnapshotSource(true, false),
            CursorSnapshotSource::kNative);
  EXPECT_EQ(SelectCursorSnapshotSource(false, true),
            CursorSnapshotSource::kDxgi);
  EXPECT_EQ(SelectCursorSnapshotSource(false, false),
            CursorSnapshotSource::kNone);
}

TEST(DisplayCaptureTest, RequestsFrameWhenLiveCursorStateChanges) {
  CursorSnapshot unavailable;
  CursorSnapshot previous;
  previous.available = true;
  previous.position = POINT{10, 20};
  previous.handle = reinterpret_cast<HCURSOR>(1);
  previous.flags = CURSOR_SHOWING;

  EXPECT_FALSE(CursorSnapshotChanged(unavailable, unavailable));
  EXPECT_TRUE(CursorSnapshotChanged(unavailable, previous));
  EXPECT_TRUE(CursorSnapshotChanged(previous, unavailable));
  EXPECT_FALSE(CursorSnapshotChanged(previous, previous));
  CursorSnapshot moved = previous;
  moved.position.x = 11;
  EXPECT_TRUE(CursorSnapshotChanged(previous, moved));
  CursorSnapshot shape_changed = previous;
  shape_changed.handle = reinterpret_cast<HCURSOR>(2);
  EXPECT_TRUE(CursorSnapshotChanged(previous, shape_changed));
  CursorSnapshot hidden = previous;
  hidden.flags = 0;
  EXPECT_TRUE(CursorSnapshotChanged(previous, hidden));
}

TEST(DisplayCaptureTest, ReportsSanitizedInteractiveTopology) {
  if (!InventoryEnabled()) {
    GTEST_SKIP() << "set IMCODES_RUN_DISPLAY_INVENTORY=1 in the active session";
  }
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  const std::vector<DisplayInfo> displays = EnumerateDisplays();
  RecordProperty("display_count", static_cast<int>(displays.size()));
  RecordProperty("topology_state",
                 displays.empty() ? "unavailable" : "available");
  for (size_t index = 0; index < displays.size(); ++index) {
    const DisplayInfo& display = displays[index];
    std::ostringstream value;
    value << "bounds=" << display.desktop_rect.left << ','
          << display.desktop_rect.top << ',' << display.desktop_rect.right
          << ',' << display.desktop_rect.bottom << ";physical="
          << display.width << 'x' << display.height << ";rotation="
          << display.rotation_degrees << ";dpiScale=" << std::fixed
          << std::setprecision(2) << display.dpi_scale << ";primary="
          << (display.primary ? "true" : "false");
    RecordProperty("display_" + std::to_string(index), value.str());
  }
}

TEST(DisplayCaptureTest, ProducesFramesWithoutPersistingPixels) {
  if (!CaptureLivenessEnabled()) {
    GTEST_SKIP() << "set IMCODES_RUN_DISPLAY_CAPTURE_LIVENESS=1 in the active session";
  }
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  const std::vector<DisplayInfo> displays = EnumerateDisplays();
  ASSERT_FALSE(displays.empty());
  auto selected = displays.begin();
  if (RequireImcodesVirtualDisplay()) {
    selected = std::find_if(displays.begin(), displays.end(),
                            [](const DisplayInfo& display) {
                              return display.imcodes_virtual;
                            });
    ASSERT_NE(selected, displays.end());
  }
  RecordProperty("selected_imcodes_virtual", selected->imcodes_virtual);
  // Mirror the worker exactly: the GDI fallback is always permitted and only
  // engages once DXGI has produced no frame at all.
  auto source =
      DxgiDesktopSource::Create(*selected, CaptureFallback::kDesktopGdi);
  ASSERT_TRUE(source);
  MetadataOnlyFrameSink sink;
  source->AddOrUpdateSink(&sink, webrtc::VideoSinkWants());
  source->Start();
  DWORD session_id = 0;
  ProcessIdToSessionId(GetCurrentProcessId(), &session_id);
  RecordProperty("process_session_id", static_cast<int>(session_id));
  RecordProperty("window_station", UserObjectName(GetProcessWindowStation()));
  RecordProperty("thread_desktop",
                 UserObjectName(GetThreadDesktop(GetCurrentThreadId())));
  RecordProperty("remote_session", GetSystemMetrics(SM_REMOTESESSION) != 0);

  // Desktop Duplication is change-driven and need not return an initial frame
  // on a perfectly static desktop. Create and move one small, non-activating
  // test-only window on this process's desktop. This is bounded and reversible,
  // and the test still never inspects or persists frame contents.
  std::this_thread::sleep_for(std::chrono::milliseconds(750));
  BoundedDesktopStimulus stimulus(selected->desktop_rect);
  RecordProperty("stimulus_created", stimulus.created());
  for (int offset = 0; offset < 48 && sink.frames() == 0; offset += 4) {
    stimulus.Move(offset);
    std::this_thread::sleep_for(std::chrono::milliseconds(100));
  }
  const auto deadline = std::chrono::steady_clock::now() +
                        std::chrono::seconds(10);
  while (sink.frames() == 0 && std::chrono::steady_clock::now() < deadline) {
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
  }
  source->Stop();
  source->RemoveSink(&sink);
  RecordProperty("frames_observed", static_cast<int>(sink.frames()));
  RecordProperty("frame_width", sink.width());
  RecordProperty("frame_height", sink.height());
  RecordProperty("capture_failures",
                 static_cast<int>(source->dropped_frames()));
  RecordProperty("native_dxgi_frames",
                 static_cast<int>(source->native_dxgi_frames()));
  RecordProperty("gdi_attempts", static_cast<int>(source->gdi_attempts()));
  RecordProperty("gdi_last_error", static_cast<int>(source->gdi_last_error()));
  EXPECT_GT(sink.frames(), 0u);
  EXPECT_EQ(sink.width(), selected->width);
  EXPECT_EQ(sink.height(), selected->height);
}

TEST(DisplayCaptureTest, D3D11TexturePoolRecyclesSlotsAndRespectsGenerations) {
  Microsoft::WRL::ComPtr<ID3D11Device> device;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> context;
  if (!CreateTestD3D11Device(&device, &context)) {
    GTEST_SKIP() << "no D3D11 hardware or WARP adapter available";
  }

  auto pool = std::make_shared<D3D11TexturePool>();
  std::vector<webrtc::scoped_refptr<D3D11TextureVideoFrameBuffer>> held;
  for (size_t i = 0; i < D3D11TexturePool::kMaxPoolSlots; ++i) {
    auto slot = pool->Acquire(device.Get(), 64, 32);
    ASSERT_TRUE(slot.texture);
    EXPECT_EQ(slot.slot_index, i);
    auto buf = D3D11TextureVideoFrameBuffer::Create(
        device, context, slot.texture, 64, 32, 0, pool, slot.slot_index,
        slot.generation);
    ASSERT_TRUE(buf);
    held.push_back(buf);
  }
  EXPECT_EQ(pool->PoolSize(), D3D11TexturePool::kMaxPoolSlots);
  EXPECT_EQ(pool->ActiveInUseCount(), D3D11TexturePool::kMaxPoolSlots);

  // Acquiring past kMaxPoolSlots must yield an overflow slot without stalling
  // or clobbering active slots.
  auto overflow_slot = pool->Acquire(device.Get(), 64, 32);
  ASSERT_TRUE(overflow_slot.texture);
  EXPECT_EQ(overflow_slot.slot_index, D3D11TexturePool::kUnpooledSlot);
  auto overflow_buf = D3D11TextureVideoFrameBuffer::Create(
      device, context, overflow_slot.texture, 64, 32, 0, pool,
      overflow_slot.slot_index, overflow_slot.generation);
  ASSERT_TRUE(overflow_buf);

  // Releasing slot 0 makes it reusable without growing the pool.
  held[0] = nullptr;
  EXPECT_EQ(pool->ActiveInUseCount(), D3D11TexturePool::kMaxPoolSlots - 1);
  auto reused = pool->Acquire(device.Get(), 64, 32);
  ASSERT_TRUE(reused.texture);
  EXPECT_EQ(reused.slot_index, 0u);
  EXPECT_EQ(pool->PoolSize(), D3D11TexturePool::kMaxPoolSlots);
  held[0] = D3D11TextureVideoFrameBuffer::Create(
      device, context, reused.texture, 64, 32, 0, pool, reused.slot_index,
      reused.generation);

  // Geometry change advances generation; dropping older-generation buffers must
  // not release the newer generation's slot.
  const uint64_t old_gen = pool->Generation();
  auto resized_slot = pool->Acquire(device.Get(), 128, 64);
  ASSERT_TRUE(resized_slot.texture);
  EXPECT_GT(pool->Generation(), old_gen);
  EXPECT_EQ(pool->ActiveInUseCount(), 1u);
  auto resized_buf = D3D11TextureVideoFrameBuffer::Create(
      device, context, resized_slot.texture, 128, 64, 0, pool,
      resized_slot.slot_index, resized_slot.generation);
  held.clear();
  overflow_buf = nullptr;
  EXPECT_EQ(pool->ActiveInUseCount(), 1u);
  resized_buf = nullptr;
  EXPECT_EQ(pool->ActiveInUseCount(), 0u);
}

TEST(DisplayCaptureTest,
     D3D11TextureBufferPerformsLazyToI420WithRotationAndShieldEnforcement) {
  Microsoft::WRL::ComPtr<ID3D11Device> device;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> context;
  if (!CreateTestD3D11Device(&device, &context)) {
    GTEST_SKIP() << "no D3D11 hardware or WARP adapter available";
  }

  auto pool = std::make_shared<D3D11TexturePool>();
  auto tex = CreateSolidTestBgraTexture(device.Get(), 64, 32, 40, 200, 120);
  ASSERT_TRUE(tex);

  // Non-rotated buffer: lazy ToI420() caches output and reads non-black pixels.
  auto slot = pool->Acquire(device.Get(), 64, 32);
  ASSERT_TRUE(slot.texture);
  context->CopyResource(slot.texture.Get(), tex.Get());
  auto buf = D3D11TextureVideoFrameBuffer::Create(
      device, context, slot.texture, 64, 32, 0, pool, slot.slot_index,
      slot.generation);
  ASSERT_TRUE(buf);
  EXPECT_EQ(buf->type(), webrtc::VideoFrameBuffer::Type::kNative);
  EXPECT_EQ(buf->storage_representation(), kD3D11TextureBufferStorageTag);
  EXPECT_EQ(buf->width(), 64);
  EXPECT_EQ(buf->height(), 32);

  auto i420_a = buf->ToI420();
  auto i420_b = buf->ToI420();
  ASSERT_TRUE(i420_a);
  EXPECT_EQ(i420_a.get(), i420_b.get());
  EXPECT_EQ(i420_a->width(), 64);
  EXPECT_EQ(i420_a->height(), 32);
  EXPECT_GT(i420_a->DataY()[0], 100);

  // 90-degree rotated buffer swaps logical width/height and rotates ToI420().
  auto rot_buf = D3D11TextureVideoFrameBuffer::Create(device, context, tex, 64,
                                                      32, 90);
  ASSERT_TRUE(rot_buf);
  EXPECT_EQ(rot_buf->width(), 32);
  EXPECT_EQ(rot_buf->height(), 64);
  EXPECT_EQ(rot_buf->texture_width(), 64);
  EXPECT_EQ(rot_buf->texture_height(), 32);
  auto rot_i420 = rot_buf->ToI420();
  ASSERT_TRUE(rot_i420);
  EXPECT_EQ(rot_i420->width(), 32);
  EXPECT_EQ(rot_i420->height(), 64);

  // Privacy shield single chokepoint: native GPU frames must NEVER pass
  // BroadcastFrame while EngagePrivacyShield() is active.
  DisplayInfo display;
  display.id = "test_display";
  display.width = 64;
  display.height = 32;
  auto source = DxgiDesktopSource::Create(display, CaptureFallback::kNone);
  ASSERT_TRUE(source);
  MetadataOnlyFrameSink sink;
  source->AddOrUpdateSink(&sink, webrtc::VideoSinkWants());

  source->EngagePrivacyShield();
  const uint64_t gen_before = source->shield_generation();
  source->BroadcastBufferForTest(buf);
  EXPECT_EQ(sink.frames(), 1u);
  EXPECT_EQ(sink.last_buffer_type(),
            static_cast<int>(webrtc::VideoFrameBuffer::Type::kI420));
  EXPECT_NE(sink.last_storage(), kD3D11TextureBufferStorageTag);
  EXPECT_GT(source->shield_generation(), gen_before);

  source->ReleasePrivacyShield();
  source->BroadcastBufferForTest(buf);
  EXPECT_EQ(sink.frames(), 2u);
  EXPECT_EQ(sink.last_buffer_type(),
            static_cast<int>(webrtc::VideoFrameBuffer::Type::kNative));
  EXPECT_EQ(sink.last_storage(), kD3D11TextureBufferStorageTag);

  source->RemoveSink(&sink);
}

}  // namespace
}  // namespace imcodes::rd
