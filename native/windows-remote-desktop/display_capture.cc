#include "third_party/imcodes_remote_desktop/display_capture.h"

#include "third_party/imcodes_remote_desktop/brand_logo_generated.h"

#include <d3d11.h>
#include <d3d11_1.h>
#include <d3d11_4.h>
#include <dxgi1_2.h>
#include <shellscalingapi.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <cstring>
#include <iomanip>
#include <optional>
#include <sstream>
#include <utility>

#include "api/make_ref_counted.h"
#include "api/video/i420_buffer.h"
#include "libyuv/convert.h"
#include "libyuv/rotate.h"
#include "rtc_base/logging.h"
#include "system_wrappers/include/clock.h"
#include "third_party/imcodes_remote_desktop/external_display_source.h"
#include "third_party/imcodes_remote_desktop/json_protocol.h"
#include "third_party/imcodes_remote_desktop/worker_policy.h"

namespace imcodes::rd {
namespace {

// The viewer already has an authoritative local system cursor. Embedding the
// Windows cursor in the video creates a second cursor which visibly freezes
// whenever browser hover delivery stalls, while clicks still move it. Keep the
// captured desktop cursor-free so the viewer never presents conflicting cursor
// positions.
constexpr bool kEmbedRemoteCursorInVideo = false;

/** The name Windows gives a desktop handle, empty when it cannot be read. */
std::wstring DesktopNameOf(HDESK desktop) {
  wchar_t name[64]{};
  DWORD needed = 0;
  if (!GetUserObjectInformationW(desktop, UOI_NAME, name, sizeof(name),
                                 &needed)) {
    return {};
  }
  return name;
}

std::string Narrow(const wchar_t* value) {
  if (!value || !*value) return {};
  const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value,
                                       -1, nullptr, 0, nullptr, nullptr);
  if (size <= 1) return {};
  std::string result(static_cast<size_t>(size), '\0');
  WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value, -1,
                      result.data(), size, nullptr, nullptr);
  result.pop_back();
  return result;
}

std::string DisplayId(const LUID& luid, UINT output_index) {
  std::ostringstream id;
  id << "display_" << std::hex << std::setw(8) << std::setfill('0')
     << static_cast<uint32_t>(luid.HighPart) << std::setw(8)
     << static_cast<uint32_t>(luid.LowPart) << "_" << std::dec << output_index;
  return id.str();
}

int RotationDegrees(DXGI_MODE_ROTATION rotation) {
  switch (rotation) {
    case DXGI_MODE_ROTATION_ROTATE90:
      return 90;
    case DXGI_MODE_ROTATION_ROTATE180:
      return 180;
    case DXGI_MODE_ROTATION_ROTATE270:
      return 270;
    default:
      return 0;
  }
}

bool IsImcodesVirtualDisplay(const wchar_t* device_name) {
  for (DWORD index = 0;; ++index) {
    DISPLAY_DEVICEW device{};
    device.cb = sizeof(device);
    if (!EnumDisplayDevicesW(nullptr, index, &device, 0)) return false;
    if (lstrcmpiW(device.DeviceName, device_name) != 0) continue;
    return lstrcmpW(device.DeviceString, L"IM.codes Headless Display") == 0 &&
           lstrcmpiW(device.DeviceID, L"ImcodesVirtualDisplay") == 0;
  }
}

constexpr DISPLAYCONFIG_DEVICE_INFO_TYPE kGetSourceDpiScale =
    static_cast<DISPLAYCONFIG_DEVICE_INFO_TYPE>(-3);
constexpr DISPLAYCONFIG_DEVICE_INFO_TYPE kSetSourceDpiScale =
    static_cast<DISPLAYCONFIG_DEVICE_INFO_TYPE>(-4);

struct DisplayConfigSourceDpiScaleGet {
  DISPLAYCONFIG_DEVICE_INFO_HEADER header{};
  int32_t min_scale_relative = 0;
  int32_t current_scale_relative = 0;
  int32_t max_scale_relative = 0;
};

struct DisplayConfigSourceDpiScaleSet {
  DISPLAYCONFIG_DEVICE_INFO_HEADER header{};
  int32_t scale_relative = 0;
};

static_assert(sizeof(DisplayConfigSourceDpiScaleGet) == 32);
static_assert(sizeof(DisplayConfigSourceDpiScaleSet) == 24);

std::optional<DISPLAYCONFIG_PATH_SOURCE_INFO> FindDisplayConfigSource(
    const std::wstring& device_name) {
  for (int attempt = 0; attempt < 3; ++attempt) {
    UINT32 path_count = 0;
    UINT32 mode_count = 0;
    LONG result = GetDisplayConfigBufferSizes(
        QDC_ONLY_ACTIVE_PATHS, &path_count, &mode_count);
    if (result != ERROR_SUCCESS || path_count == 0) return std::nullopt;
    std::vector<DISPLAYCONFIG_PATH_INFO> paths(path_count);
    std::vector<DISPLAYCONFIG_MODE_INFO> modes(mode_count);
    result = QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &path_count,
                                paths.data(), &mode_count, modes.data(),
                                nullptr);
    if (result == ERROR_INSUFFICIENT_BUFFER) continue;
    if (result != ERROR_SUCCESS) return std::nullopt;
    paths.resize(path_count);
    for (const auto& path : paths) {
      DISPLAYCONFIG_SOURCE_DEVICE_NAME source_name{};
      source_name.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
      source_name.header.size = sizeof(source_name);
      source_name.header.adapterId = path.sourceInfo.adapterId;
      source_name.header.id = path.sourceInfo.id;
      if (DisplayConfigGetDeviceInfo(&source_name.header) == ERROR_SUCCESS &&
          _wcsicmp(source_name.viewGdiDeviceName, device_name.c_str()) == 0) {
        return path.sourceInfo;
      }
    }
    return std::nullopt;
  }
  return std::nullopt;
}

libyuv::RotationMode LibyuvRotation(int degrees) {
  switch (degrees) {
    case 90:
      return libyuv::kRotate90;
    case 180:
      return libyuv::kRotate180;
    case 270:
      return libyuv::kRotate270;
    default:
      return libyuv::kRotate0;
  }
}

Microsoft::WRL::ComPtr<ID3D11Texture2D> CreateVramBgraTexture(
    ID3D11Device* device,
    UINT width,
    UINT height) {
  if (!device || width == 0 || height == 0) return nullptr;
  D3D11_TEXTURE2D_DESC desc{};
  desc.Width = width;
  desc.Height = height;
  desc.MipLevels = 1;
  desc.ArraySize = 1;
  desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
  desc.SampleDesc.Count = 1;
  desc.Usage = D3D11_USAGE_DEFAULT;
  desc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
  desc.CPUAccessFlags = 0;
  desc.MiscFlags = 0;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> texture;
  if (FAILED(device->CreateTexture2D(&desc, nullptr, &texture))) return nullptr;
  return texture;
}

Microsoft::WRL::ComPtr<ID3D11Texture2D> CreateStagingBgraTexture(
    ID3D11Device* device,
    UINT width,
    UINT height) {
  if (!device || width == 0 || height == 0) return nullptr;
  D3D11_TEXTURE2D_DESC desc{};
  desc.Width = width;
  desc.Height = height;
  desc.MipLevels = 1;
  desc.ArraySize = 1;
  desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
  desc.SampleDesc.Count = 1;
  desc.Usage = D3D11_USAGE_STAGING;
  desc.BindFlags = 0;
  desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
  desc.MiscFlags = 0;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> staging;
  if (FAILED(device->CreateTexture2D(&desc, nullptr, &staging))) return nullptr;
  return staging;
}

webrtc::scoped_refptr<webrtc::I420BufferInterface> ConvertMappedBgraToI420(
    ID3D11DeviceContext* context,
    ID3D11Texture2D* staging,
    ID3D11Texture2D* source,
    int tex_width,
    int tex_height,
    int rotation_degrees) {
  if (!context || !staging || !source || tex_width <= 0 || tex_height <= 0) {
    return nullptr;
  }
  context->CopyResource(staging, source);
  D3D11_MAPPED_SUBRESOURCE mapped{};
  if (FAILED(context->Map(staging, 0, D3D11_MAP_READ, 0, &mapped)) ||
      !mapped.pData) {
    return nullptr;
  }
  auto raw = webrtc::I420Buffer::Create(tex_width, tex_height);
  if (!raw) {
    context->Unmap(staging, 0);
    return nullptr;
  }
  const int converted = libyuv::ARGBToI420(
      static_cast<const uint8_t*>(mapped.pData),
      static_cast<int>(mapped.RowPitch), raw->MutableDataY(), raw->StrideY(),
      raw->MutableDataU(), raw->StrideU(), raw->MutableDataV(), raw->StrideV(),
      tex_width, tex_height);
  context->Unmap(staging, 0);
  if (converted != 0) return nullptr;
  if (rotation_degrees == 0) return raw;
  const bool swap = rotation_degrees == 90 || rotation_degrees == 270;
  auto rotated = webrtc::I420Buffer::Create(swap ? tex_height : tex_width,
                                            swap ? tex_width : tex_height);
  if (!rotated ||
      libyuv::I420Rotate(raw->DataY(), raw->StrideY(), raw->DataU(),
                         raw->StrideU(), raw->DataV(), raw->StrideV(),
                         rotated->MutableDataY(), rotated->StrideY(),
                         rotated->MutableDataU(), rotated->StrideU(),
                         rotated->MutableDataV(), rotated->StrideV(), tex_width,
                         tex_height, LibyuvRotation(rotation_degrees)) != 0) {
    return nullptr;
  }
  return rotated;
}

}  // namespace

D3D11TexturePool::AcquiredSlot D3D11TexturePool::Acquire(ID3D11Device* device,
                                                         UINT width,
                                                         UINT height) {
  if (!device || width == 0 || height == 0) return {};
  std::lock_guard<std::mutex> lock(mutex_);
  if (device_.Get() != device || width_ != width || height_ != height) {
    slots_.clear();
    device_ = device;
    width_ = width;
    height_ = height;
    ++generation_;
  }
  for (size_t index = 0; index < slots_.size(); ++index) {
    if (!slots_[index].in_use && slots_[index].texture) {
      slots_[index].in_use = true;
      return {slots_[index].texture, index, generation_};
    }
  }
  if (slots_.size() < kMaxPoolSlots) {
    Microsoft::WRL::ComPtr<ID3D11Texture2D> created =
        CreateVramBgraTexture(device, width, height);
    if (!created) return {};
    slots_.push_back({created, true});
    return {std::move(created), slots_.size() - 1, generation_};
  }
  // Pool is strictly bounded at kMaxPoolSlots; callers treat saturation as a
  // backpressure frame drop rather than allocating unbounded VRAM textures.
  return {};
}

void D3D11TexturePool::ReleaseSlot(size_t slot_index, uint64_t generation) {
  if (slot_index == kUnpooledSlot) return;
  std::lock_guard<std::mutex> lock(mutex_);
  if (generation != generation_ || slot_index >= slots_.size()) return;
  slots_[slot_index].in_use = false;
}

size_t D3D11TexturePool::PoolSize() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return slots_.size();
}

size_t D3D11TexturePool::ActiveInUseCount() const {
  std::lock_guard<std::mutex> lock(mutex_);
  size_t active = 0;
  for (const auto& slot : slots_) {
    if (slot.in_use) ++active;
  }
  return active;
}

bool D3D11TexturePool::IsSaturatedForDevice(ID3D11Device* device) const {
  if (!device) return false;
  std::lock_guard<std::mutex> lock(mutex_);
  if (device_.Get() != device || slots_.size() < kMaxPoolSlots) return false;
  for (const auto& slot : slots_) {
    if (!slot.in_use && slot.texture) return false;
  }
  return true;
}

uint64_t D3D11TexturePool::Generation() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return generation_;
}

webrtc::scoped_refptr<webrtc::I420BufferInterface>
D3D11TexturePool::ReadbackToI420(ID3D11Device* device,
                                 ID3D11DeviceContext* context,
                                 ID3D11Texture2D* texture,
                                 int tex_width,
                                 int tex_height,
                                 int rotation_degrees) {
  if (!device || !context || !texture || tex_width <= 0 || tex_height <= 0) {
    return nullptr;
  }
  std::lock_guard<std::mutex> lock(staging_mutex_);
  const UINT w = static_cast<UINT>(tex_width);
  const UINT h = static_cast<UINT>(tex_height);
  if (!lazy_staging_ || lazy_staging_device_.Get() != device ||
      lazy_staging_width_ != w || lazy_staging_height_ != h) {
    lazy_staging_ = CreateStagingBgraTexture(device, w, h);
    lazy_staging_device_ = lazy_staging_ ? device : nullptr;
    lazy_staging_width_ = lazy_staging_ ? w : 0;
    lazy_staging_height_ = lazy_staging_ ? h : 0;
  }
  return ConvertMappedBgraToI420(context, lazy_staging_.Get(), texture,
                                 tex_width, tex_height, rotation_degrees);
}

webrtc::scoped_refptr<D3D11TextureVideoFrameBuffer>
D3D11TextureVideoFrameBuffer::Create(
    Microsoft::WRL::ComPtr<ID3D11Device> device,
    Microsoft::WRL::ComPtr<ID3D11DeviceContext> context,
    Microsoft::WRL::ComPtr<ID3D11Texture2D> texture,
    int tex_width,
    int tex_height,
    int rotation_degrees,
    std::shared_ptr<D3D11TexturePool> pool,
    size_t slot_index,
    uint64_t pool_generation) {
  if (!device || !context || !texture || tex_width <= 0 || tex_height <= 0) {
    return nullptr;
  }
  return webrtc::scoped_refptr<D3D11TextureVideoFrameBuffer>(
      new webrtc::RefCountedObject<D3D11TextureVideoFrameBuffer>(
          std::move(device), std::move(context), std::move(texture), tex_width,
          tex_height, rotation_degrees, std::move(pool), slot_index,
          pool_generation));
}

D3D11TextureVideoFrameBuffer::D3D11TextureVideoFrameBuffer(
    Microsoft::WRL::ComPtr<ID3D11Device> device,
    Microsoft::WRL::ComPtr<ID3D11DeviceContext> context,
    Microsoft::WRL::ComPtr<ID3D11Texture2D> texture,
    int tex_width,
    int tex_height,
    int rotation_degrees,
    std::shared_ptr<D3D11TexturePool> pool,
    size_t slot_index,
    uint64_t pool_generation)
    : device_(std::move(device)),
      context_(std::move(context)),
      texture_(std::move(texture)),
      tex_width_(tex_width),
      tex_height_(tex_height),
      rotation_degrees_(rotation_degrees),
      pool_(std::move(pool)),
      slot_index_(slot_index),
      pool_generation_(pool_generation) {}

D3D11TextureVideoFrameBuffer::~D3D11TextureVideoFrameBuffer() {
  texture_.Reset();
  context_.Reset();
  device_.Reset();
  if (pool_) pool_->ReleaseSlot(slot_index_, pool_generation_);
}

int D3D11TextureVideoFrameBuffer::width() const {
  return (rotation_degrees_ == 90 || rotation_degrees_ == 270) ? tex_height_
                                                               : tex_width_;
}

int D3D11TextureVideoFrameBuffer::height() const {
  return (rotation_degrees_ == 90 || rotation_degrees_ == 270) ? tex_width_
                                                               : tex_height_;
}

webrtc::scoped_refptr<webrtc::I420BufferInterface>
D3D11TextureVideoFrameBuffer::ToI420() {
  std::lock_guard<std::mutex> lock(i420_mutex_);
  if (cached_i420_) return cached_i420_;
  if (pool_) {
    cached_i420_ = pool_->ReadbackToI420(device_.Get(), context_.Get(),
                                         texture_.Get(), tex_width_,
                                         tex_height_, rotation_degrees_);
  } else {
    Microsoft::WRL::ComPtr<ID3D11Texture2D> staging =
        CreateStagingBgraTexture(device_.Get(), static_cast<UINT>(tex_width_),
                                 static_cast<UINT>(tex_height_));
    cached_i420_ = ConvertMappedBgraToI420(context_.Get(), staging.Get(),
                                           texture_.Get(), tex_width_,
                                           tex_height_, rotation_degrees_);
  }
  return cached_i420_;
}

/**
 * The resolutions a display's driver actually offers, deduplicated across
 * refresh rates and colour depths and ordered largest first. Bounded, because
 * a driver may enumerate hundreds of near-identical modes and the browser only
 * needs the distinct sizes an operator can pick.
 */
std::vector<DisplayMode> EnumerateDisplayModes(const std::wstring& device_name,
                                              int current_width,
                                              int current_height) {
  std::vector<DisplayMode> modes;
  if (device_name.empty()) return modes;
  DEVMODEW mode{};
  mode.dmSize = sizeof(mode);
  // Walks the whole enumeration rather than stopping at the first N: order is
  // the driver's business, so trimming happens after sorting.
  for (DWORD index = 0;
       index < kMaxEnumeratedDisplayModes &&
       EnumDisplaySettingsExW(device_name.c_str(), index, &mode, 0);
       ++index) {
    modes.push_back({static_cast<int>(mode.dmPelsWidth),
                     static_cast<int>(mode.dmPelsHeight)});
  }
  FinalizeDisplayModeList(&modes, current_width, current_height);
  return modes;
}

std::vector<DisplayInfo> EnumerateDisplays() {
  std::vector<DisplayInfo> displays;
  Microsoft::WRL::ComPtr<IDXGIFactory1> factory;
  if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) return displays;
  for (UINT adapter_index = 0; displays.size() < kMaxDisplays;
       ++adapter_index) {
    Microsoft::WRL::ComPtr<IDXGIAdapter1> adapter;
    if (factory->EnumAdapters1(adapter_index, &adapter) == DXGI_ERROR_NOT_FOUND)
      break;
    DXGI_ADAPTER_DESC1 adapter_desc{};
    if (FAILED(adapter->GetDesc1(&adapter_desc))) continue;
    for (UINT output_index = 0; displays.size() < kMaxDisplays;
         ++output_index) {
      Microsoft::WRL::ComPtr<IDXGIOutput> output;
      if (adapter->EnumOutputs(output_index, &output) == DXGI_ERROR_NOT_FOUND)
        break;
      DXGI_OUTPUT_DESC desc{};
      if (FAILED(output->GetDesc(&desc)) || !desc.AttachedToDesktop) continue;
      DisplayInfo info;
      info.id = DisplayId(adapter_desc.AdapterLuid, output_index);
      info.label = Narrow(desc.DeviceName);
      info.device_name = desc.DeviceName;
      info.desktop_rect = desc.DesktopCoordinates;
      info.width = desc.DesktopCoordinates.right - desc.DesktopCoordinates.left;
      info.height = desc.DesktopCoordinates.bottom - desc.DesktopCoordinates.top;
      info.rotation_degrees = RotationDegrees(desc.Rotation);
      info.primary = desc.DesktopCoordinates.left == 0 &&
                     desc.DesktopCoordinates.top == 0;
      info.imcodes_virtual = IsImcodesVirtualDisplay(desc.DeviceName);
      if (info.imcodes_virtual) info.label = "IM.codes Headless Display";
      info.adapter_luid = adapter_desc.AdapterLuid;
      info.output_index = output_index;
      UINT dpi_x = 96;
      UINT dpi_y = 96;
      if (SUCCEEDED(GetDpiForMonitor(desc.Monitor, MDT_EFFECTIVE_DPI,
                                     &dpi_x, &dpi_y))) {
        info.dpi_scale = std::clamp(static_cast<double>(dpi_x) / 96.0,
                                    0.5, 8.0);
      }
      info.modes =
          EnumerateDisplayModes(info.device_name, info.width, info.height);
      if (info.width > 0 && info.height > 0) displays.push_back(info);
    }
  }
  std::stable_sort(displays.begin(), displays.end(),
                   [](const DisplayInfo& left, const DisplayInfo& right) {
                     if (left.primary != right.primary) return left.primary;
                     if (left.desktop_rect.top != right.desktop_rect.top)
                       return left.desktop_rect.top < right.desktop_rect.top;
                     return left.desktop_rect.left < right.desktop_rect.left;
                   });
  if (displays.size() < kMaxDisplays) {
    const std::vector<ExternalDisplayDescriptor> external_displays =
        DiscoverExternalDisplays();
    for (const ExternalDisplayDescriptor& desc : external_displays) {
      if (displays.size() >= kMaxDisplays) break;
      DisplayInfo info;
      info.id = desc.display_id;
      info.label = desc.label;
      info.desktop_rect = {0, 0, desc.width, desc.height};
      info.width = desc.width;
      info.height = desc.height;
      info.rotation_degrees = 0;
      info.dpi_scale = desc.dpi_scale;
      info.primary = false;
      info.available = true;
      info.imcodes_virtual = false;
      info.external_source = true;
      info.external_source_id = desc.source_id;
      info.external_pid = desc.pid;
      info.external_use_keyed_mutex = desc.use_keyed_mutex;
      info.modes = {{desc.width, desc.height}};
      displays.push_back(std::move(info));
    }
  }
  return displays;
}

std::string DisplaySourceKey(const DisplayInfo& display) {
  if (display.external_source) {
    std::ostringstream key;
    key << kExternalDisplaySourceKeyPrefix << display.external_source_id
        << ':' << display.external_pid << ':' << display.width << 'x'
        << display.height << ':'
        << (display.external_use_keyed_mutex ? 1 : 0);
    return key.str();
  }
  std::ostringstream key;
  key << display.id << ':' << display.desktop_rect.left << ':'
      << display.desktop_rect.top << ':' << display.desktop_rect.right << ':'
      << display.desktop_rect.bottom << ':' << display.rotation_degrees;
  return key.str();
}

CursorSnapshotSource SelectCursorSnapshotSource(bool native_available,
                                                bool dxgi_available) {
  if (native_available) return CursorSnapshotSource::kNative;
  if (dxgi_available) return CursorSnapshotSource::kDxgi;
  return CursorSnapshotSource::kNone;
}

bool CursorSnapshotChanged(const CursorSnapshot& previous,
                           const CursorSnapshot& current) {
  return previous.available != current.available ||
         (current.available &&
          (previous.position.x != current.position.x ||
           previous.position.y != current.position.y ||
           previous.handle != current.handle ||
           previous.flags != current.flags));
}

namespace {

CursorSnapshot ReadCursorSnapshot() {
  CURSORINFO cursor{};
  cursor.cbSize = sizeof(cursor);
  CursorSnapshot snapshot;
  snapshot.available = GetCursorInfo(&cursor) == TRUE;
  if (snapshot.available) {
    snapshot.position = cursor.ptScreenPos;
    snapshot.handle = cursor.hCursor;
    snapshot.flags = cursor.flags;
  }
  return snapshot;
}

}  // namespace

bool SetDisplayDpiScale(const DisplayInfo& display, int percent) {
  static constexpr std::array<int, 12> kDpiScalePercents = {
      100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500};
  if (display.device_name.empty()) return false;
  const auto desired = std::find(kDpiScalePercents.begin(),
                                 kDpiScalePercents.end(), percent);
  if (desired == kDpiScalePercents.end()) return false;
  const auto source = FindDisplayConfigSource(display.device_name);
  if (!source) return false;

  DisplayConfigSourceDpiScaleGet get{};
  get.header.type = kGetSourceDpiScale;
  get.header.size = sizeof(get);
  get.header.adapterId = source->adapterId;
  get.header.id = source->id;
  if (DisplayConfigGetDeviceInfo(&get.header) != ERROR_SUCCESS ||
      get.min_scale_relative > 0 || get.max_scale_relative < 0) {
    return false;
  }
  const int recommended_index = -get.min_scale_relative;
  const int desired_index = static_cast<int>(desired - kDpiScalePercents.begin());
  const int relative = desired_index - recommended_index;
  if (recommended_index < 0 ||
      recommended_index >= static_cast<int>(kDpiScalePercents.size()) ||
      relative < get.min_scale_relative || relative > get.max_scale_relative) {
    return false;
  }

  DisplayConfigSourceDpiScaleSet set{};
  set.header.type = kSetSourceDpiScale;
  set.header.size = sizeof(set);
  set.header.adapterId = source->adapterId;
  set.header.id = source->id;
  set.scale_relative = relative;
  return DisplayConfigSetDeviceInfo(&set.header) == ERROR_SUCCESS;
}

webrtc::scoped_refptr<DxgiDesktopSource> DxgiDesktopSource::Create(
    const DisplayInfo& display,
    CaptureFallback fallback) {
  return webrtc::make_ref_counted<DxgiDesktopSource>(display, fallback);
}

DxgiDesktopSource::DxgiDesktopSource(DisplayInfo display,
                                     CaptureFallback fallback)
    : VideoTrackSource(/*remote=*/false),
      display_(std::move(display)),
      fallback_(fallback) {}

DxgiDesktopSource::~DxgiDesktopSource() {
  Stop();
  if (cursor_dc_) {
    if (cursor_old_bitmap_) SelectObject(cursor_dc_, cursor_old_bitmap_);
    if (cursor_bitmap_) DeleteObject(cursor_bitmap_);
    DeleteDC(cursor_dc_);
  }
}

void DxgiDesktopSource::Start() {
  bool expected = false;
  if (!running_.compare_exchange_strong(expected, true)) return;
  if (display_.external_source) {
    external_stop_event_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  }
  capture_thread_ = std::thread([this] { CaptureLoop(); });
}

void DxgiDesktopSource::Stop() {
  if (!running_.exchange(false)) return;
  if (external_stop_event_) SetEvent(external_stop_event_);
  first_frame_condition_.notify_all();
  if (capture_thread_.joinable()) capture_thread_.join();
  if (external_stop_event_) {
    CloseHandle(external_stop_event_);
    external_stop_event_ = nullptr;
  }
  std::lock_guard<std::mutex> lock(state_mutex_);
  ResetDuplication();
}

bool DxgiDesktopSource::WaitForFirstFrame(
    std::chrono::milliseconds timeout) {
  if (captured_frames_.load() > 0) return true;
  std::unique_lock<std::mutex> lock(first_frame_mutex_);
  return first_frame_condition_.wait_for(lock, timeout, [this] {
    return captured_frames_.load() > 0 || !running_.load();
  }) && captured_frames_.load() > 0;
}

bool DxgiDesktopSource::InitializeDuplication() {
  ResetDuplication();
  Microsoft::WRL::ComPtr<IDXGIFactory1> factory;
  if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) return false;
  Microsoft::WRL::ComPtr<IDXGIAdapter1> selected_adapter;
  for (UINT index = 0;; ++index) {
    Microsoft::WRL::ComPtr<IDXGIAdapter1> adapter;
    if (factory->EnumAdapters1(index, &adapter) == DXGI_ERROR_NOT_FOUND) break;
    DXGI_ADAPTER_DESC1 desc{};
    if (SUCCEEDED(adapter->GetDesc1(&desc)) &&
        desc.AdapterLuid.HighPart == display_.adapter_luid.HighPart &&
        desc.AdapterLuid.LowPart == display_.adapter_luid.LowPart) {
      selected_adapter = adapter;
      break;
    }
  }
  if (!selected_adapter) return false;
  const D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1,
                                      D3D_FEATURE_LEVEL_11_0,
                                      D3D_FEATURE_LEVEL_10_1,
                                      D3D_FEATURE_LEVEL_10_0};
  D3D_FEATURE_LEVEL selected_level{};
  UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
  HRESULT hr = D3D11CreateDevice(selected_adapter.Get(),
                                 D3D_DRIVER_TYPE_UNKNOWN, nullptr, flags,
                                 levels, ARRAYSIZE(levels), D3D11_SDK_VERSION,
                                 &device_, &selected_level, &context_);
  if (FAILED(hr)) {
    last_dxgi_hr_.store(static_cast<int32_t>(hr));
    return false;
  }
  duplication_multithread_protected_ =
      EnsureD3D11MultithreadProtected(context_.Get());
  Microsoft::WRL::ComPtr<IDXGIOutput> output;
  hr = selected_adapter->EnumOutputs(display_.output_index, &output);
  if (FAILED(hr)) {
    last_dxgi_hr_.store(static_cast<int32_t>(hr));
    return false;
  }
  Microsoft::WRL::ComPtr<IDXGIOutput1> output1;
  hr = output.As(&output1);
  if (FAILED(hr)) {
    last_dxgi_hr_.store(static_cast<int32_t>(hr));
    return false;
  }
  hr = output1->DuplicateOutput(device_.Get(), &duplication_);
  last_dxgi_hr_.store(static_cast<int32_t>(hr));
  if (FAILED(hr)) {
    return false;
  }
  return true;
}

void DxgiDesktopSource::ResetDuplication() {
  if (duplication_ || device_) {
    ++duplication_resets_;
  }
  texture_pool_.reset();
  duplication_.Reset();
  context_.Reset();
  device_.Reset();
  surface_width_ = 0;
  surface_height_ = 0;
  last_cursor_snapshot_ = {};
  {
    std::lock_guard<std::recursive_mutex> lock(broadcast_mutex_);
    last_frame_ = nullptr;
    last_broadcast_us_ = 0;
    last_shield_width_ = 0;
    last_shield_height_ = 0;
  }
  has_dxgi_desktop_frame_ = false;
  duplication_multithread_protected_ = false;
  last_capture_saturated_ = false;
}

void DxgiDesktopSource::RequestDesktopRebind(const std::wstring& desktop_name) {
  {
    std::lock_guard<std::mutex> lock(desktop_request_mutex_);
    requested_desktop_ = desktop_name;
  }
  desktop_rebind_requested_.store(true);
}

std::wstring DxgiDesktopSource::BoundDesktop() const {
  std::lock_guard<std::mutex> lock(desktop_request_mutex_);
  return bound_desktop_name_;
}

// Returns false while the move has not happened yet, so the caller can keep the
// request pending. Windows refuses the open and the bind for as long as it is
// mid-switch, and a source that swallowed that failure would sit on a desktop
// it can no longer read for the rest of the session — a picture frozen with no
// way back.
bool DxgiDesktopSource::BindCaptureThreadToRequestedDesktop() {
  std::wstring requested;
  {
    std::lock_guard<std::mutex> lock(desktop_request_mutex_);
    requested = requested_desktop_;
  }
  HDESK target = requested.empty()
      ? OpenInputDesktop(0, FALSE, GENERIC_ALL)
      : OpenDesktopW(requested.c_str(), 0, FALSE, GENERIC_ALL);
  if (!target) return false;
  if (!SetThreadDesktop(target)) {
    CloseDesktop(target);
    return false;
  }
  if (bound_desktop_) CloseDesktop(bound_desktop_);
  bound_desktop_ = target;
  {
    std::lock_guard<std::mutex> lock(desktop_request_mutex_);
    bound_desktop_name_ = requested.empty() ? DesktopNameOf(target) : requested;
  }
  // The duplication and any GDI fallback belong to the desktop left behind.
  ResetDuplication();
  gdi_active_ = false;
  gdi_active_diag_.store(false);
  gdi_dxgi_probe_ticks_remaining_ = 0;
  first_frame_waits_ = 0;
  return true;
}

void DxgiDesktopSource::SetTargetFps(int fps) {
  const int clamped = fps <= 0 ? 240 : std::clamp(fps, 5, 240);
  target_fps_.store(clamped, std::memory_order_release);
}

void DxgiDesktopSource::CaptureLoop() {
  if (display_.external_source) {
    ExternalCaptureLoop();
    return;
  }
  SetThreadDescription(GetCurrentThread(), L"IM.codes DXGI capture");
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  ScopedHighResolutionTimer high_res_timer(1);
  auto next_frame = std::chrono::steady_clock::now();
  while (running_) {
    {
      std::lock_guard<std::mutex> lock(state_mutex_);
      // Kept pending until the bind actually lands: a switch that is refused
      // this tick is retried on the next one instead of stranding capture.
      if (desktop_rebind_requested_.load() &&
          BindCaptureThreadToRequestedDesktop()) {
        desktop_rebind_requested_.store(false);
      }
      bool captured = false;
      last_capture_waited_ = false;
      last_capture_saturated_ = false;
      if (gdi_active_) {
        captured = CaptureDesktopGdi();
        // Do not replace a healthy fallback with a one-shot 16 ms DXGI probe.
        // Desktop Duplication is change-driven, so a newly created interface
        // commonly returns WAIT_TIMEOUT until DWM or the pointer next changes.
        // Probe beside GDI for a bounded window and promote only after DXGI
        // has delivered a real frame.
        if (duplication_ && gdi_dxgi_probe_ticks_remaining_ > 0) {
          if (CaptureOne(CaptureWaitPolicy::kRequireFreshFrame)) {
            gdi_active_ = false;
            gdi_active_diag_.store(false);
            gdi_dxgi_probe_ticks_remaining_ = 0;
            captured = true;
          } else if (!duplication_ ||
                     --gdi_dxgi_probe_ticks_remaining_ <= 0) {
            ResetDuplication();
            gdi_dxgi_probe_ticks_remaining_ = 0;
          }
        }
      } else if (!duplication_ && !InitializeDuplication()) {
        captured = false;
      } else {
        captured = CaptureOne();
      }
      if (gdi_active_ && !duplication_ &&
          ++gdi_dxgi_retry_ticks_ >= kGdiFallbackDxgiRetryTicks) {
        // Give the hardware path a chance to come back: a desktop that stopped
        // presenting can start again, and GDI is the slower fallback.
        gdi_dxgi_retry_ticks_ = 0;
        if (InitializeDuplication())
          gdi_dxgi_probe_ticks_remaining_ = kGdiFallbackDxgiProbeTicks;
      }
      if (!last_capture_saturated_ &&
          AdvanceGdiFallbackState(captured,
                                  fallback_ == CaptureFallback::kDesktopGdi,
                                  &first_frame_waits_)) {
        gdi_active_ = true;
        gdi_active_diag_.store(true);
        gdi_dxgi_retry_ticks_ = 0;
        gdi_dxgi_probe_ticks_remaining_ = 0;
        ResetDuplication();
        captured = CaptureDesktopGdi();
      }
      if (captured) {
        consecutive_failures_ = 0;
        first_frame_waits_ = 0;
      } else {
        // A static desktop normally produces DXGI wait timeouts, and pool
        // saturation reflects downstream backpressure rather than capture failure.
        // Preserve the duplication in both cases; only real errors drive reset.
        if (!last_capture_waited_ && !last_capture_saturated_) {
          ++consecutive_failures_;
          ++capture_failures_;
        }
        ++dropped_frames_;
      }
      if (consecutive_failures_ >= 5) {
        if (!gdi_active_) ResetDuplication();
        consecutive_failures_ = 0;
      }
    }
    const int target_fps =
        std::clamp(target_fps_.load(std::memory_order_relaxed), 5, 240);
    const auto frame_interval =
        std::chrono::microseconds(1'000'000 / target_fps);
    next_frame += frame_interval;
    std::this_thread::sleep_until(next_frame);
    const auto now = std::chrono::steady_clock::now();
    if (now - next_frame > std::chrono::milliseconds(250)) {
      next_frame = now;
    }
  }
  CoUninitialize();
}

void DxgiDesktopSource::ExternalCaptureLoop() {
  SetThreadDescription(GetCurrentThread(),
                       L"IM.codes external display capture");
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  ScopedHighResolutionTimer high_res_timer(1);

  if (!IsValidExternalDisplaySourceId(display_.external_source_id)) {
    CoUninitialize();
    return;
  }
  const std::wstring texture_name =
      DeriveExternalDisplayTextureName(display_.external_source_id);
  const std::wstring event_name =
      DeriveExternalDisplayEventName(display_.external_source_id);

  Microsoft::WRL::ComPtr<ID3D11Device1> device1;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> shared_texture;
  Microsoft::WRL::ComPtr<IDXGIKeyedMutex> keyed_mutex;
  HANDLE frame_event = nullptr;
  ExternalInitialFrameController initial_frame;
  auto next_retry = std::chrono::steady_clock::now();
  auto next_pid_check = next_retry;

  auto reset_external = [&]() {
    initial_frame.OnReset();
    keyed_mutex.Reset();
    shared_texture.Reset();
    device1.Reset();
    if (frame_event) {
      CloseHandle(frame_event);
      frame_event = nullptr;
    }
    std::lock_guard<std::mutex> lock(state_mutex_);
    ResetDuplication();
  };

  auto ensure_external = [&]() -> bool {
    if (device_ && context_ && device1 && shared_texture &&
        (!display_.external_use_keyed_mutex || keyed_mutex)) {
      return true;
    }
    reset_external();
    if (display_.external_pid != 0 &&
        !VerifySameUserProcessAlive(display_.external_pid)) {
      return false;
    }
    const D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1,
                                        D3D_FEATURE_LEVEL_11_0,
                                        D3D_FEATURE_LEVEL_10_1,
                                        D3D_FEATURE_LEVEL_10_0};
    D3D_FEATURE_LEVEL selected_level{};
    Microsoft::WRL::ComPtr<ID3D11Device> local_device;
    Microsoft::WRL::ComPtr<ID3D11DeviceContext> local_context;
    HRESULT hr = D3D11CreateDevice(
        nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
        D3D11_CREATE_DEVICE_BGRA_SUPPORT, levels, ARRAYSIZE(levels),
        D3D11_SDK_VERSION, &local_device, &selected_level, &local_context);
    if (FAILED(hr)) {
      last_dxgi_hr_.store(static_cast<int32_t>(hr));
      return false;
    }
    Microsoft::WRL::ComPtr<ID3D11Device1> local_device1;
    hr = local_device.As(&local_device1);
    if (FAILED(hr)) {
      last_dxgi_hr_.store(static_cast<int32_t>(hr));
      return false;
    }
    Microsoft::WRL::ComPtr<ID3D11Texture2D> local_shared;
    hr = local_device1->OpenSharedResourceByName(
        texture_name.c_str(), DXGI_SHARED_RESOURCE_READ,
        IID_PPV_ARGS(&local_shared));
    last_dxgi_hr_.store(static_cast<int32_t>(hr));
    if (FAILED(hr) || !local_shared) return false;
    D3D11_TEXTURE2D_DESC desc{};
    local_shared->GetDesc(&desc);
    if (desc.Width < static_cast<UINT>(kExternalDisplayMinWidth) ||
        desc.Width > static_cast<UINT>(kExternalDisplayMaxWidth) ||
        desc.Height < static_cast<UINT>(kExternalDisplayMinHeight) ||
        desc.Height > static_cast<UINT>(kExternalDisplayMaxHeight) ||
        desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM) {
      return false;
    }
    Microsoft::WRL::ComPtr<IDXGIKeyedMutex> local_mutex;
    if (display_.external_use_keyed_mutex) {
      hr = local_shared.As(&local_mutex);
      if (FAILED(hr) || !local_mutex) {
        last_dxgi_hr_.store(static_cast<int32_t>(hr));
        return false;
      }
    }
    HANDLE local_event = OpenEventW(SYNCHRONIZE, FALSE, event_name.c_str());
    {
      std::lock_guard<std::mutex> lock(state_mutex_);
      device_ = std::move(local_device);
      context_ = std::move(local_context);
      duplication_multithread_protected_ =
          EnsureD3D11MultithreadProtected(context_.Get());
    }
    device1 = std::move(local_device1);
    shared_texture = std::move(local_shared);
    keyed_mutex = std::move(local_mutex);
    frame_event = local_event;
    return true;
  };

  auto sleep_with_stop = [&](DWORD wait_ms) {
    if (external_stop_event_) {
      WaitForSingleObject(external_stop_event_, wait_ms);
    } else {
      std::this_thread::sleep_for(std::chrono::milliseconds(wait_ms));
    }
  };

  while (running_.load()) {
    const auto now = std::chrono::steady_clock::now();
    if (display_.external_pid != 0 && now >= next_pid_check) {
      next_pid_check = now + std::chrono::milliseconds(500);
      if (!VerifySameUserProcessAlive(display_.external_pid)) {
        reset_external();
        sleep_with_stop(50);
        continue;
      }
    }
    if (!shared_texture) {
      if (now < next_retry) {
        sleep_with_stop(25);
        continue;
      }
      if (!ensure_external()) {
        ++capture_failures_;
        ++dropped_frames_;
        next_retry = std::chrono::steady_clock::now() +
                     std::chrono::milliseconds(100);
        sleep_with_stop(25);
        continue;
      }
      // Grab the initial frame immediately after opening a new shared texture
      // so static external displays do not stall waiting for frame_event.
      initial_frame.OnTextureOpened();
    }

    const int target_fps =
        std::clamp(target_fps_.load(std::memory_order_relaxed), 5, 240);
    const DWORD wait_ms =
        static_cast<DWORD>(std::clamp(1000 / target_fps, 4, 200));
    bool stop_requested = false;
    switch (initial_frame.NextPreAcquireWait(frame_event != nullptr)) {
      case ExternalCaptureWaitAction::kCheckStopOnly:
        if (external_stop_event_ &&
            WaitForSingleObject(external_stop_event_, 0) == WAIT_OBJECT_0) {
          stop_requested = true;
        }
        break;
      case ExternalCaptureWaitAction::kWaitFrameEvent: {
        DWORD wait_result = WAIT_TIMEOUT;
        if (external_stop_event_) {
          HANDLE wait_handles[2] = {external_stop_event_, frame_event};
          wait_result =
              WaitForMultipleObjects(2, wait_handles, FALSE, wait_ms);
          if (wait_result == WAIT_OBJECT_0) {
            stop_requested = true;
            break;
          }
        } else {
          wait_result = WaitForSingleObject(frame_event, wait_ms);
        }
        if (wait_result == WAIT_TIMEOUT) {
          ReuseLastFrameAfterWait();
          continue;
        }
        if (wait_result != WAIT_OBJECT_0 + (external_stop_event_ ? 1 : 0)) {
          reset_external();
          ++capture_failures_;
          ++dropped_frames_;
          continue;
        }
        break;
      }
      case ExternalCaptureWaitAction::kSleepRetry:
        sleep_with_stop(wait_ms);
        break;
    }
    if (stop_requested) break;
    if (!running_.load()) break;

    D3D11TexturePool::AcquiredSlot acquired_slot;
    D3D11_TEXTURE2D_DESC desc{};
    Microsoft::WRL::ComPtr<ID3D11Device> local_device;
    Microsoft::WRL::ComPtr<ID3D11DeviceContext> local_context;
    std::shared_ptr<D3D11TexturePool> local_pool;
    bool mt_protected = false;
    {
      std::lock_guard<std::mutex> lock(state_mutex_);
      local_device = device_;
      local_context = context_;
      mt_protected = duplication_multithread_protected_;
      if (!texture_pool_) texture_pool_ = std::make_shared<D3D11TexturePool>();
      local_pool = texture_pool_;
    }
    if (!local_device || !local_context || !local_pool) {
      reset_external();
      continue;
    }
    if (local_pool->IsSaturatedForDevice(local_device.Get())) {
      last_capture_saturated_ = true;
      ++dropped_frames_;
      if (initial_frame.ShouldSleepAfterFailure()) sleep_with_stop(wait_ms);
      continue;
    }

    struct KeyedMutexGuard {
      IDXGIKeyedMutex* mutex = nullptr;
      bool locked = false;
      ~KeyedMutexGuard() {
        if (locked && mutex) mutex->ReleaseSync(0);
      }
    } mutex_guard{keyed_mutex.Get()};

    if (display_.external_use_keyed_mutex) {
      if (!keyed_mutex) {
        reset_external();
        continue;
      }
      const HRESULT lock_hr =
          keyed_mutex->AcquireSync(0, kExternalDisplayKeyedMutexTimeoutMs);
      if (lock_hr == WAIT_TIMEOUT) {
        // Keep retrying at frame cadence before the first frame succeeds so
        // static screens recover without busy-spinning or blocking forever.
        if (initial_frame.ShouldSleepAfterFailure()) sleep_with_stop(wait_ms);
        continue;
      }
      if (lock_hr == WAIT_ABANDONED || FAILED(lock_hr)) {
        last_dxgi_hr_.store(static_cast<int32_t>(lock_hr));
        reset_external();
        ++capture_failures_;
        ++dropped_frames_;
        next_retry = std::chrono::steady_clock::now() +
                     std::chrono::milliseconds(100);
        continue;
      }
      mutex_guard.locked = true;
    }

    shared_texture->GetDesc(&desc);
    if (desc.Width < static_cast<UINT>(kExternalDisplayMinWidth) ||
        desc.Width > static_cast<UINT>(kExternalDisplayMaxWidth) ||
        desc.Height < static_cast<UINT>(kExternalDisplayMinHeight) ||
        desc.Height > static_cast<UINT>(kExternalDisplayMaxHeight) ||
        desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM) {
      reset_external();
      ++capture_failures_;
      ++dropped_frames_;
      continue;
    }
    acquired_slot =
        local_pool->Acquire(local_device.Get(), desc.Width, desc.Height);
    if (!acquired_slot.texture) {
      ++dropped_frames_;
      if (initial_frame.ShouldSleepAfterFailure()) sleep_with_stop(wait_ms);
      continue;
    }
    local_context->CopyResource(acquired_slot.texture.Get(),
                                shared_texture.Get());
    if (!display_.external_use_keyed_mutex) {
      local_context->Flush();
    }
    // Release keyed mutex before broadcasting / encoding.
    if (mutex_guard.locked) {
      keyed_mutex->ReleaseSync(0);
      mutex_guard.locked = false;
    }

    surface_width_ = desc.Width;
    surface_height_ = desc.Height;
    if (!mt_protected) {
      mt_protected = EnsureD3D11MultithreadProtected(local_context.Get());
      std::lock_guard<std::mutex> lock(state_mutex_);
      duplication_multithread_protected_ = mt_protected;
    }
    if (!mt_protected) {
      auto cpu_i420 = local_pool->ReadbackToI420(
          local_device.Get(), local_context.Get(), acquired_slot.texture.Get(),
          static_cast<int>(desc.Width), static_cast<int>(desc.Height), 0);
      local_pool->ReleaseSlot(acquired_slot.slot_index,
                              acquired_slot.generation);
      if (!cpu_i420) {
        ++dropped_frames_;
        if (initial_frame.ShouldSleepAfterFailure()) sleep_with_stop(wait_ms);
        continue;
      }
      StoreAndBroadcastFrame(cpu_i420);
      initial_frame.OnFrameBroadcast();
      continue;
    }

    auto native_buffer = D3D11TextureVideoFrameBuffer::Create(
        std::move(local_device), std::move(local_context),
        std::move(acquired_slot.texture), static_cast<int>(desc.Width),
        static_cast<int>(desc.Height), 0, std::move(local_pool),
        acquired_slot.slot_index, acquired_slot.generation);
    if (!native_buffer) {
      ++dropped_frames_;
      if (initial_frame.ShouldSleepAfterFailure()) sleep_with_stop(wait_ms);
      continue;
    }
    StoreAndBroadcastFrame(native_buffer);
    initial_frame.OnFrameBroadcast();
    ++native_dxgi_frames_;
  }

  reset_external();
  CoUninitialize();
}

bool DxgiDesktopSource::ReuseLastFrameAfterWait() {
  // A completely static desktop may not yield another DXGI frame for a long
  // time. Re-submit the last immutable buffer at a bounded cadence so an
  // upstream PLI/keyframe request can recover without turning capture into a
  // screenshot poll or continuously re-encoding an unchanged desktop.
  // While privacy_shielded_ is engaged, last_frame_ is intentionally null so
  // no real pixel is cached; synthesize and broadcast the shield frame from
  // known geometry instead so static shielded desktops never go stale.
  std::lock_guard<std::recursive_mutex> lock(broadcast_mutex_);
  const int64_t now_us =
      webrtc::Clock::GetRealTimeClock()->TimeInMicroseconds();
  if (now_us - last_broadcast_us_ < 2'000'000) return true;
  if (privacy_shielded_.load()) {
    const int width =
        last_shield_width_ > 0 ? last_shield_width_ : display_.width;
    const int height =
        last_shield_height_ > 0 ? last_shield_height_ : display_.height;
    if (width > 0 && height > 0) {
      if (auto shield = PrivacyFrame(width, height)) {
        BroadcastFrame(shield);
      }
    }
    return true;
  }
  if (last_frame_) BroadcastFrame(last_frame_);
  return true;
}

bool DxgiDesktopSource::RequestImmediateFrame() noexcept {
  std::lock_guard<std::recursive_mutex> lock(broadcast_mutex_);
  if (privacy_shielded_.load() || !last_frame_) return false;
  BroadcastFrame(last_frame_);
  return true;
}

bool DxgiDesktopSource::CaptureOne(CaptureWaitPolicy wait_policy) {
  if (!duplication_ || !device_ || !context_) return false;
  if (texture_pool_ && texture_pool_->IsSaturatedForDevice(device_.Get())) {
    // Skip AcquireNextFrame while every bounded pool slot is held downstream
    // so Desktop Duplication preserves any pending screen update until headroom
    // returns, rather than consuming the last desktop change and replaying a
    // stale frame forever once the desktop goes idle.
    last_capture_saturated_ = true;
    return false;
  }
  D3D11TexturePool::AcquiredSlot acquired_slot;
  D3D11_TEXTURE2D_DESC desc{};
  {
    // Declared strictly BEFORE `resource` and `texture` so C++ reverse-order
    // destruction resets both COM references before ReleaseFrame() runs on
    // every exit path, without holding pointers to stack ComPtrs.
    struct DxgiAcquiredFrameGuard {
      IDXGIOutputDuplication* duplication = nullptr;
      bool acquired = false;
      ~DxgiAcquiredFrameGuard() {
        if (acquired && duplication) duplication->ReleaseFrame();
      }
    } frame_guard{duplication_.Get()};

    Microsoft::WRL::ComPtr<IDXGIResource> resource;
    Microsoft::WRL::ComPtr<ID3D11Texture2D> texture;

    DXGI_OUTDUPL_FRAME_INFO frame_info{};
    const HRESULT acquired =
        duplication_->AcquireNextFrame(16, &frame_info, &resource);
    last_dxgi_hr_.store(static_cast<int32_t>(acquired));
    const CaptureAcquireAction acquire_action =
        ClassifyCaptureAcquireResult(acquired);
    if (acquire_action == CaptureAcquireAction::kWait) {
      last_capture_waited_ = true;
      // A GDI recovery probe starts with the fallback's last_frame_. Reusing it
      // here would falsely declare DXGI recovered and then freeze the session
      // on that immutable GDI image. Only the ordinary active-DXGI path may
      // reuse a cached frame while Desktop Duplication reports no desktop
      // change.
      if (!CanReuseCaptureFrameAfterWait(
              wait_policy, has_dxgi_desktop_frame_ && last_frame_ != nullptr)) {
        return false;
      }
      return ReuseLastFrameAfterWait();
    }
    if (acquire_action == CaptureAcquireAction::kReset) {
      ResetDuplication();
      return false;
    }
    if (acquire_action != CaptureAcquireAction::kFrame) return false;
    frame_guard.acquired = true;

    if (!ConsumeFrameMetadata(frame_info)) return false;

    const DxgiAcquiredFrameAction frame_action = ClassifyDxgiAcquiredFrame(
        frame_info.LastPresentTime.QuadPart, wait_policy,
        has_dxgi_desktop_frame_ && last_frame_ != nullptr);
    if (frame_action == DxgiAcquiredFrameAction::kWaitForDesktopImage) {
      last_capture_waited_ = true;
      return false;
    }
    if (frame_action == DxgiAcquiredFrameAction::kReuseLastFrame) {
      last_capture_waited_ = true;
      return ReuseLastFrameAfterWait();
    }

    if (FAILED(resource.As(&texture)) || !texture) return false;
    texture->GetDesc(&desc);
    if (desc.Width == 0 || desc.Height == 0 ||
        desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM) {
      return false;
    }
    if (!texture_pool_) {
      texture_pool_ = std::make_shared<D3D11TexturePool>();
    }
    acquired_slot =
        texture_pool_->Acquire(device_.Get(), desc.Width, desc.Height);
    if (!acquired_slot.texture) {
      if (texture_pool_->ActiveInUseCount() >= D3D11TexturePool::kMaxPoolSlots) {
        last_capture_saturated_ = true;
      }
      return false;
    }
    // GPU-to-GPU copy inside VRAM before ReleaseFrame() returns the surface
    // to DWM; no staging allocation or CPU Map happens on the DXGI hot path.
    context_->CopyResource(acquired_slot.texture.Get(), texture.Get());
  }

  surface_width_ = desc.Width;
  surface_height_ = desc.Height;
  if (!duplication_multithread_protected_) {
    // Re-check once in case protection was toggled externally, otherwise keep
    // context_ strictly on the capture thread and convert to CPU I420 here.
    duplication_multithread_protected_ =
        EnsureD3D11MultithreadProtected(context_.Get());
  }
  if (!duplication_multithread_protected_) {
    auto cpu_i420 = texture_pool_->ReadbackToI420(
        device_.Get(), context_.Get(), acquired_slot.texture.Get(),
        static_cast<int>(desc.Width), static_cast<int>(desc.Height),
        display_.rotation_degrees);
    texture_pool_->ReleaseSlot(acquired_slot.slot_index,
                               acquired_slot.generation);
    if (!cpu_i420) return false;
    last_cursor_snapshot_ = ReadCursorSnapshot();
    StoreAndBroadcastFrame(cpu_i420);
    has_dxgi_desktop_frame_ = true;
    return true;
  }

  auto native_buffer = D3D11TextureVideoFrameBuffer::Create(
      device_, context_, std::move(acquired_slot.texture),
      static_cast<int>(desc.Width), static_cast<int>(desc.Height),
      display_.rotation_degrees, texture_pool_, acquired_slot.slot_index,
      acquired_slot.generation);
  if (!native_buffer) {
    texture_pool_->ReleaseSlot(acquired_slot.slot_index,
                               acquired_slot.generation);
    return false;
  }
  last_cursor_snapshot_ = ReadCursorSnapshot();
  StoreAndBroadcastFrame(native_buffer);
  ++native_dxgi_frames_;
  has_dxgi_desktop_frame_ = true;
  return true;
}

bool DxgiDesktopSource::CaptureDesktopGdi() {
  ++gdi_attempts_;
  if (display_.width <= 0 || display_.height <= 0 ||
      !EnsureCursorSurface(display_.width, display_.height)) {
    gdi_last_error_ = ERROR_INVALID_DATA;
    return false;
  }
  const HDC screen = GetDC(nullptr);
  if (!screen) {
    gdi_last_error_ = GetLastError();
    return false;
  }
  SetLastError(ERROR_SUCCESS);
  const BOOL copied = BitBlt(
      cursor_dc_, 0, 0, display_.width, display_.height, screen,
      display_.desktop_rect.left, display_.desktop_rect.top,
      SRCCOPY | CAPTUREBLT);
  ReleaseDC(nullptr, screen);
  if (!copied) {
    gdi_last_error_ = GetLastError();
    return false;
  }
  GdiFlush();
  if (!BroadcastBgraFrame(display_.width, display_.height)) {
    gdi_last_error_ = ERROR_INVALID_PIXEL_FORMAT;
    return false;
  }
  gdi_last_error_ = ERROR_SUCCESS;
  return true;
}

bool DxgiDesktopSource::BroadcastBgraFrame(int width, int height) {
  if (!cursor_bits_ || width <= 0 || height <= 0) return false;
  if constexpr (kEmbedRemoteCursorInVideo)
    CompositeCursor(cursor_bits_, width * 4, width, height);

  auto raw = webrtc::I420Buffer::Create(width, height);
  if (libyuv::ARGBToI420(cursor_bits_, width * 4,
                         raw->MutableDataY(), raw->StrideY(),
                         raw->MutableDataU(), raw->StrideU(),
                         raw->MutableDataV(), raw->StrideV(), width,
                         height) != 0) {
    return false;
  }
  webrtc::scoped_refptr<webrtc::I420Buffer> output = raw;
  if (display_.rotation_degrees != 0) {
    const bool swap = display_.rotation_degrees == 90 ||
                      display_.rotation_degrees == 270;
    output = webrtc::I420Buffer::Create(swap ? height : width,
                                        swap ? width : height);
    if (libyuv::I420Rotate(
            raw->DataY(), raw->StrideY(), raw->DataU(), raw->StrideU(),
            raw->DataV(), raw->StrideV(), output->MutableDataY(),
            output->StrideY(), output->MutableDataU(), output->StrideU(),
            output->MutableDataV(), output->StrideV(), width, height,
            LibyuvRotation(display_.rotation_degrees)) != 0) {
      return false;
    }
  }
  last_cursor_snapshot_ = ReadCursorSnapshot();
  StoreAndBroadcastFrame(output);
  return true;
}

void DxgiDesktopSource::EngagePrivacyShield() {
  std::lock_guard<std::recursive_mutex> lock(broadcast_mutex_);
  const bool had_active_stream =
      last_frame_ != nullptr || last_shield_width_ > 0 ||
      captured_frames_.load() > 0;
  const int width = last_frame_ && last_frame_->width() > 0
                        ? last_frame_->width()
                        : (last_shield_width_ > 0 ? last_shield_width_
                                                  : display_.width);
  const int height = last_frame_ && last_frame_->height() > 0
                         ? last_frame_->height()
                         : (last_shield_height_ > 0 ? last_shield_height_
                                                    : display_.height);
  privacy_shielded_.store(true);
  last_frame_ = nullptr;
  last_broadcast_us_ = 0;
  if (had_active_stream && width > 0 && height > 0) {
    last_shield_width_ = width;
    last_shield_height_ = height;
    if (auto shield = PrivacyFrame(width, height)) {
      BroadcastFrame(shield);
    }
  }
}

void DxgiDesktopSource::ReleasePrivacyShield() {
  std::lock_guard<std::recursive_mutex> lock(broadcast_mutex_);
  privacy_shielded_.store(false);
  last_frame_ = nullptr;
  last_broadcast_us_ = 0;
  last_shield_width_ = 0;
  last_shield_height_ = 0;
}

/**
 * The opaque frame shown to every viewer while the shield is up.
 *
 * Generated locally from constants: it carries no captured pixel and nothing
 * the requester supplied, so it cannot leak either the screen behind it or
 * anything an attacker chose to put in the request. A flat IM.codes-blue
 * field is deliberate -- a viewer must be able to tell shielded from frozen,
 * and a frozen last-good frame is exactly what we must never send.
 */
namespace {

/**
 * The privacy field colour, IM.codes #0F1724. Written as RGB constants so the
 * flat fill and the logo compositing below derive from ONE source instead of
 * two hand-tuned YUV triples that could drift apart.
 */
constexpr int kBrandFieldR = 15;
constexpr int kBrandFieldG = 23;
constexpr int kBrandFieldB = 36;

int ClampByte(int value) { return value < 0 ? 0 : (value > 255 ? 255 : value); }

// BT.601 studio swing, the range libwebrtc expects for I420.
int RgbToY(int r, int g, int b) {
  return ClampByte(((66 * r + 129 * g + 25 * b + 128) / 256) + 16);
}
int RgbToU(int r, int g, int b) {
  return ClampByte(((-38 * r - 74 * g + 112 * b + 128) / 256) + 128);
}
int RgbToV(int r, int g, int b) {
  return ClampByte(((112 * r - 94 * g - 18 * b + 128) / 256) + 128);
}

/** Largest compiled bitmap; the privacy mark never wants a smaller one. */
const brand::LogoBitmap* LargestBrandBitmap() {
  const brand::LogoBitmap* best = nullptr;
  for (int i = 0; i < brand::kLogoBitmapCount; ++i) {
    if (!best || brand::kLogoBitmaps[i].size > best->size) {
      best = &brand::kLogoBitmaps[i];
    }
  }
  return best;
}

/**
 * Composite the canonical compiled logo into the centre of an already
 * flat-filled I420 privacy frame.
 *
 * Every byte comes from brand_logo_generated.h -- the single generated product
 * derived from web/public/imcodes-brand-logo.png -- plus the constants
 * above. Nothing here reads a captured surface, a requester string, a file or
 * the network, so the mark cannot become a channel for the very thing the
 * privacy epoch exists to hide.
 *
 * Returns false without writing anything when the geometry cannot be proven
 * safe. The caller keeps the flat field in that case; it must never fall back
 * to the real frame.
 */
bool CompositeBrandMark(webrtc::I420Buffer* buffer, int width, int height) {
  if (!buffer || width <= 0 || height <= 0) return false;
  // Odd dimensions make the 4:2:0 chroma mapping of an interior rectangle
  // ambiguous at its edges. Refuse rather than write a half-covered block.
  if ((width % 2) != 0 || (height % 2) != 0) return false;

  const brand::LogoBitmap* bitmap = LargestBrandBitmap();
  if (!bitmap || !bitmap->premultiplied_bgra || bitmap->size <= 0) return false;

  // Integer replication only: no resampler, so the result is byte-identical on
  // every host and no filtering code can misread the source buffer.
  const int shorter = width < height ? width : height;
  const int target = shorter / 6;
  int scale = target / bitmap->size;
  if (scale < 1) scale = 1;
  const int edge = bitmap->size * scale;
  if (edge <= 0 || edge > width || edge > height) return false;

  // Even origin so each 2x2 chroma block is fully inside or fully outside.
  const int left = ((width - edge) / 2) & ~1;
  const int top = ((height - edge) / 2) & ~1;
  if (left < 0 || top < 0 || left + edge > width || top + edge > height) {
    return false;
  }

  const int stride_y = buffer->StrideY();
  const int stride_u = buffer->StrideU();
  const int stride_v = buffer->StrideV();
  // Stride is never assumed to equal width; a narrower stride than the region
  // we are about to touch would mean writing into the next row.
  if (stride_y < width || stride_u < (width + 1) / 2 ||
      stride_v < (width + 1) / 2) {
    return false;
  }

  uint8_t* const data_y = buffer->MutableDataY();
  uint8_t* const data_u = buffer->MutableDataU();
  uint8_t* const data_v = buffer->MutableDataV();
  if (!data_y || !data_u || !data_v) return false;

  const uint8_t* const src = bitmap->premultiplied_bgra;
  const int size = bitmap->size;

  // Two passes so chroma can average the composited 2x2 block rather than
  // sampling one corner of it.
  for (int y = 0; y < edge; y += 2) {
    for (int x = 0; x < edge; x += 2) {
      int sum_r = 0;
      int sum_g = 0;
      int sum_b = 0;
      for (int dy = 0; dy < 2; ++dy) {
        for (int dx = 0; dx < 2; ++dx) {
          const int sx = (x + dx) / scale;
          const int sy = (y + dy) / scale;
          // Defensive: replication maths already keeps this in range, but a
          // future scale change must not silently read past the array.
          if (sx < 0 || sy < 0 || sx >= size || sy >= size) return false;
          const size_t index = (static_cast<size_t>(sy) * size + sx) * 4;
          const int pb = src[index];
          const int pg = src[index + 1];
          const int pr = src[index + 2];
          const int alpha = src[index + 3];
          // Premultiplied source over the constant field:
          //   out = src + field * (255 - a) / 255
          const int inverse = 255 - alpha;
          const int r = ClampByte(pr + kBrandFieldR * inverse / 255);
          const int g = ClampByte(pg + kBrandFieldG * inverse / 255);
          const int b = ClampByte(pb + kBrandFieldB * inverse / 255);
          data_y[static_cast<size_t>(top + y + dy) * stride_y + left + x + dx] =
              static_cast<uint8_t>(RgbToY(r, g, b));
          sum_r += r;
          sum_g += g;
          sum_b += b;
        }
      }
      const int avg_r = sum_r / 4;
      const int avg_g = sum_g / 4;
      const int avg_b = sum_b / 4;
      const size_t chroma_row = static_cast<size_t>(top + y) / 2;
      const size_t chroma_col = static_cast<size_t>(left + x) / 2;
      data_u[chroma_row * stride_u + chroma_col] =
          static_cast<uint8_t>(RgbToU(avg_r, avg_g, avg_b));
      data_v[chroma_row * stride_v + chroma_col] =
          static_cast<uint8_t>(RgbToV(avg_r, avg_g, avg_b));
    }
  }
  return true;
}

}  // namespace

webrtc::scoped_refptr<webrtc::I420Buffer> DxgiDesktopSource::PrivacyFrame(
    int width, int height) {
  if (!privacy_buffer_ || privacy_buffer_->width() != width ||
      privacy_buffer_->height() != height) {
    privacy_buffer_ = webrtc::I420Buffer::Create(width, height);
    if (!privacy_buffer_) return nullptr;
    // Flat brand field first, derived from the RGB constants above so it and
    // the composited mark agree by construction.
    webrtc::I420Buffer::SetBlack(privacy_buffer_.get());
    std::memset(privacy_buffer_->MutableDataY(),
                static_cast<uint8_t>(RgbToY(kBrandFieldR, kBrandFieldG, kBrandFieldB)),
                static_cast<size_t>(privacy_buffer_->StrideY()) * height);
    std::memset(privacy_buffer_->MutableDataU(),
                static_cast<uint8_t>(RgbToU(kBrandFieldR, kBrandFieldG, kBrandFieldB)),
                static_cast<size_t>(privacy_buffer_->StrideU()) * ((height + 1) / 2));
    std::memset(privacy_buffer_->MutableDataV(),
                static_cast<uint8_t>(RgbToV(kBrandFieldR, kBrandFieldG, kBrandFieldB)),
                static_cast<size_t>(privacy_buffer_->StrideV()) * ((height + 1) / 2));
    // Attribution. A failed mark leaves the opaque field exactly as it is --
    // it is never a reason to show the desktop.
    CompositeBrandMark(privacy_buffer_.get(), width, height);
  }
  return privacy_buffer_;
}

void DxgiDesktopSource::StoreAndBroadcastFrame(
    const webrtc::scoped_refptr<webrtc::VideoFrameBuffer>& buffer) {
  std::lock_guard<std::recursive_mutex> lock(broadcast_mutex_);
  if (privacy_shielded_.load()) {
    last_frame_ = nullptr;
  } else {
    last_frame_ = buffer;
  }
  BroadcastFrame(buffer);
}

void DxgiDesktopSource::BroadcastFrame(
    const webrtc::scoped_refptr<webrtc::VideoFrameBuffer>& buffer) {
  std::lock_guard<std::recursive_mutex> lock(broadcast_mutex_);
  // Single chokepoint: every capture path reaches libwebrtc through here, so
  // the shield cannot be bypassed by adding another source.
  webrtc::scoped_refptr<webrtc::VideoFrameBuffer> outgoing = buffer;
  if (buffer && buffer->width() > 0 && buffer->height() > 0) {
    last_shield_width_ = buffer->width();
    last_shield_height_ = buffer->height();
  }
  if (privacy_shielded_.load() && buffer) {
    outgoing = PrivacyFrame(buffer->width(), buffer->height());
    // If the substitute could not be allocated we drop the frame entirely
    // rather than fall back to the real one: no picture is an acceptable
    // outcome, the owner's password is not.
    if (!outgoing) return;
  }
  const int64_t clock_us =
      webrtc::Clock::GetRealTimeClock()->TimeInMicroseconds();
  const int64_t now_us = std::max(last_broadcast_us_ + 1, clock_us);
  webrtc::VideoFrame frame = webrtc::VideoFrame::Builder()
                                  .set_video_frame_buffer(outgoing)
                                  .set_timestamp_us(now_us)
                                  .set_rotation(webrtc::kVideoRotation_0)
                                  .build();
  broadcaster_.OnFrame(frame);
  // Advances for shielded frames too: END proves freshness by requiring a
  // generation strictly newer than the one the shield went up at.
  shield_generation_.fetch_add(1);
  last_broadcast_us_ = now_us;
  captured_frames_++;
  first_frame_condition_.notify_all();
}

bool DxgiDesktopSource::ConsumeFrameMetadata(
    const DXGI_OUTDUPL_FRAME_INFO& frame_info) {
  protected_content_masked_ = frame_info.ProtectedContentMaskedOut != FALSE;
  if (protected_content_masked_) return false;
  if (frame_info.TotalMetadataBufferSize > 0) {
    if (frame_metadata_.size() < frame_info.TotalMetadataBufferSize)
      frame_metadata_.resize(frame_info.TotalMetadataBufferSize);
    UINT move_bytes = 0;
    auto* moves = reinterpret_cast<DXGI_OUTDUPL_MOVE_RECT*>(
        frame_metadata_.data());
    if (FAILED(duplication_->GetFrameMoveRects(
            static_cast<UINT>(frame_metadata_.size()), moves,
            &move_bytes)) || move_bytes > frame_metadata_.size()) {
      return false;
    }
    UINT dirty_bytes = 0;
    auto* dirty = reinterpret_cast<RECT*>(frame_metadata_.data() + move_bytes);
    if (FAILED(duplication_->GetFrameDirtyRects(
            static_cast<UINT>(frame_metadata_.size() - move_bytes), dirty,
            &dirty_bytes)) ||
        static_cast<size_t>(move_bytes) + dirty_bytes >
            frame_metadata_.size()) {
      return false;
    }
    move_regions_ += move_bytes / sizeof(DXGI_OUTDUPL_MOVE_RECT);
    dirty_regions_ += dirty_bytes / sizeof(RECT);
  }

  if (frame_info.PointerShapeBufferSize > 0) {
    if (pointer_shape_.size() < frame_info.PointerShapeBufferSize)
      pointer_shape_.resize(frame_info.PointerShapeBufferSize);
    UINT required = 0;
    DXGI_OUTDUPL_POINTER_SHAPE_INFO shape{};
    if (FAILED(duplication_->GetFramePointerShape(
            static_cast<UINT>(pointer_shape_.size()), pointer_shape_.data(),
            &required, &shape)) || required > pointer_shape_.size() ||
        shape.Width == 0 || shape.Height == 0 || shape.Pitch == 0) {
      return false;
    }
    pointer_shape_.resize(required);
    pointer_shape_info_ = shape;
    pointer_shape_valid_ = true;
    ++pointer_updates_;
  }
  if (frame_info.LastMouseUpdateTime.QuadPart != 0) {
    pointer_position_ = frame_info.PointerPosition.Position;
    pointer_visible_ = frame_info.PointerPosition.Visible != FALSE;
    pointer_position_known_ = true;
    ++pointer_updates_;
  }
  return true;
}

bool DxgiDesktopSource::EnsureCursorSurface(int width, int height) {
  if (cursor_dc_ && cursor_width_ == width && cursor_height_ == height)
    return true;
  if (cursor_dc_) {
    if (cursor_old_bitmap_) SelectObject(cursor_dc_, cursor_old_bitmap_);
    DeleteObject(cursor_bitmap_);
    DeleteDC(cursor_dc_);
  }
  cursor_dc_ = CreateCompatibleDC(nullptr);
  BITMAPINFO info{};
  info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  info.bmiHeader.biWidth = width;
  info.bmiHeader.biHeight = -height;
  info.bmiHeader.biPlanes = 1;
  info.bmiHeader.biBitCount = 32;
  info.bmiHeader.biCompression = BI_RGB;
  cursor_bitmap_ = CreateDIBSection(cursor_dc_, &info, DIB_RGB_COLORS,
                                    reinterpret_cast<void**>(&cursor_bits_),
                                    nullptr, 0);
  if (!cursor_dc_ || !cursor_bitmap_ || !cursor_bits_) return false;
  cursor_old_bitmap_ = SelectObject(cursor_dc_, cursor_bitmap_);
  cursor_width_ = width;
  cursor_height_ = height;
  return true;
}

void DxgiDesktopSource::CompositeCursor(uint8_t* bgra, int stride,
                                        int width, int height) {
  CURSORINFO cursor{};
  cursor.cbSize = sizeof(cursor);
  const bool native_available = GetCursorInfo(&cursor) && cursor.hCursor &&
      (cursor.flags & (CURSOR_SHOWING | CURSOR_SUPPRESSED)) != 0;
  const bool dxgi_available =
      pointer_position_known_ && pointer_visible_ && pointer_shape_valid_;

  // A click injected through SendInput can make Desktop Duplication report a
  // visible pointer and then leave its position cached forever on some display
  // stacks. Hover movement uses SetCursorPos, so continuing to prefer that DXGI
  // snapshot makes the viewer's cursor freeze immediately after the first
  // click. USER32 owns the actual cursor and reports its current screen
  // position on every frame, including suppressed pointers on headless nodes.
  if (SelectCursorSnapshotSource(native_available, dxgi_available) ==
      CursorSnapshotSource::kNative) {
    ICONINFO icon{};
    if (GetIconInfo(cursor.hCursor, &icon)) {
      const int x = cursor.ptScreenPos.x - display_.desktop_rect.left -
                    static_cast<int>(icon.xHotspot);
      const int y = cursor.ptScreenPos.y - display_.desktop_rect.top -
                    static_cast<int>(icon.yHotspot);
      const BOOL drawn = DrawIconEx(cursor_dc_, x, y, cursor.hCursor, 0, 0, 0,
                                    nullptr, DI_NORMAL);
      if (icon.hbmColor) DeleteObject(icon.hbmColor);
      if (icon.hbmMask) DeleteObject(icon.hbmMask);
      if (drawn) return;
    }
  }

  if (dxgi_available) CompositeDxgiCursor(bgra, stride, width, height);
}

void DxgiDesktopSource::CompositeDxgiCursor(uint8_t* bgra, int stride,
                                            int width, int height) {
  if (!bgra || stride < width * 4 || pointer_shape_.empty()) return;
  const int cursor_x = pointer_position_.x;
  const int cursor_y = pointer_position_.y;
  const UINT shape_width = pointer_shape_info_.Width;
  UINT shape_height = pointer_shape_info_.Height;
  if (pointer_shape_info_.Type ==
      DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME) {
    if ((shape_height & 1) != 0) return;
    shape_height /= 2;
  }

  for (UINT sy = 0; sy < shape_height; ++sy) {
    const int dy = cursor_y + static_cast<int>(sy);
    if (dy < 0 || dy >= height) continue;
    for (UINT sx = 0; sx < shape_width; ++sx) {
      const int dx = cursor_x + static_cast<int>(sx);
      if (dx < 0 || dx >= width) continue;
      uint8_t* destination = bgra + static_cast<size_t>(dy) * stride +
                             static_cast<size_t>(dx) * 4;
      if (pointer_shape_info_.Type ==
          DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME) {
        const size_t byte_index = static_cast<size_t>(sy) *
                                      pointer_shape_info_.Pitch +
                                  sx / 8;
        const size_t xor_index = static_cast<size_t>(sy + shape_height) *
                                     pointer_shape_info_.Pitch +
                                 sx / 8;
        if (xor_index >= pointer_shape_.size()) return;
        const uint8_t bit = static_cast<uint8_t>(0x80u >> (sx & 7));
        const uint8_t and_mask =
            (pointer_shape_[byte_index] & bit) != 0 ? 0xff : 0x00;
        const uint8_t xor_mask =
            (pointer_shape_[xor_index] & bit) != 0 ? 0xff : 0x00;
        for (int channel = 0; channel < 3; ++channel)
          destination[channel] =
              static_cast<uint8_t>((destination[channel] & and_mask) ^
                                   xor_mask);
        destination[3] = 0xff;
        continue;
      }

      const size_t source_index = static_cast<size_t>(sy) *
                                      pointer_shape_info_.Pitch +
                                  static_cast<size_t>(sx) * 4;
      if (source_index + 4 > pointer_shape_.size()) return;
      const uint8_t* source = pointer_shape_.data() + source_index;
      if (pointer_shape_info_.Type ==
          DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR) {
        for (int channel = 0; channel < 3; ++channel) {
          destination[channel] = source[3] == 0
                                     ? destination[channel] ^ source[channel]
                                     : source[channel];
        }
        destination[3] = 0xff;
        continue;
      }
      if (pointer_shape_info_.Type !=
          DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR) {
        return;
      }
      const uint32_t alpha = source[3];
      const uint32_t inverse = 255 - alpha;
      for (int channel = 0; channel < 3; ++channel) {
        destination[channel] = static_cast<uint8_t>(
            std::min<uint32_t>(255, source[channel] +
                                        destination[channel] * inverse / 255));
      }
      destination[3] = 0xff;
    }
  }
}

}  // namespace imcodes::rd
