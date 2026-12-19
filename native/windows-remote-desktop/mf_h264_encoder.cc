#include "third_party/imcodes_remote_desktop/mf_h264_encoder.h"

#include <Windows.h>
#include <codecapi.h>
#include <d3d11_4.h>
#include <mferror.h>
#include <mfobjects.h>
#include <winver.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstring>
#include <iterator>
#include <memory>
#include <set>
#include <thread>
#include <unordered_map>
#include <utility>

#include "api/make_ref_counted.h"
#include "api/video/encoded_image.h"
#include "api/video/i420_buffer.h"
#include "api/video/video_frame_buffer.h"
#include "libyuv/convert.h"
#include "libyuv/scale.h"
#include "modules/video_coding/include/video_error_codes.h"
#include "modules/video_coding/codecs/h264/include/h264_globals.h"
#include "modules/video_coding/include/video_codec_interface.h"
#include "rtc_base/logging.h"
#include "third_party/imcodes_remote_desktop/json_protocol.h"
#include "third_party/imcodes_remote_desktop/worker_policy.h"

namespace imcodes::rd {
namespace {

static_assert(kMinRelayBitrateCapBps == kMinVideoBitrateBps);
static_assert(kPerPeerVideoBitrateBps == kMaxVideoBitrateBps);
static_assert(kMaxRelayBitrateCapBps == kMaxViewerVideoBitrateBps);
static_assert(kAggregateVideoBitrateBps == kMaxAggregateVideoBitrateBps);

using Microsoft::WRL::ComPtr;

std::mutex g_diagnostics_mutex;
MfH264RuntimeDiagnostics g_diagnostics;
std::mutex g_fallback_status_mutex;
std::unordered_map<std::string, MfH264SoftwareFallbackStatus>
    g_session_fallback_status;
std::atomic<uint64_t> g_next_software_fallback_seq{0};
constexpr size_t kMaxTrackedFallbackSessions = 64;

void RecordSessionSoftwareFallbackStatus(const std::string& session_id,
                                         SoftwareFallbackState state,
                                         uint64_t seq,
                                         bool initialized,
                                         bool hardware) {
  if (session_id.empty()) return;
  std::lock_guard<std::mutex> lock(g_fallback_status_mutex);
  if (state == SoftwareFallbackState::kNone) {
    g_session_fallback_status.erase(session_id);
    return;
  }
  if (g_session_fallback_status.size() >= kMaxTrackedFallbackSessions &&
      g_session_fallback_status.find(session_id) ==
          g_session_fallback_status.end()) {
    auto oldest = g_session_fallback_status.begin();
    for (auto it = g_session_fallback_status.begin();
         it != g_session_fallback_status.end(); ++it) {
      if (it->second.seq < oldest->second.seq) oldest = it;
    }
    if (oldest != g_session_fallback_status.end()) {
      g_session_fallback_status.erase(oldest);
    }
  }
  g_session_fallback_status[session_id] =
      MfH264SoftwareFallbackStatus{state, seq, initialized, hardware};
}
std::atomic<bool> g_hardware_encoder_allowed{true};
// -1 means mfx_mft_h264ve_*.dll has not been observed loaded in this process
// yet; never cache "not Intel" before an Intel hardware MFT actually loads.
std::atomic<int64_t> g_cached_intel_mfx_major_version{-1};

#if defined(_WIN64)
constexpr const wchar_t* kIntelMfxEncoderDllName = L"mfx_mft_h264ve_64.dll";
#else
constexpr const wchar_t* kIntelMfxEncoderDllName = L"mfx_mft_h264ve_32.dll";
#endif

std::optional<uint32_t> ProbeLoadedIntelMfxMftMajorVersion() {
  const int64_t cached =
      g_cached_intel_mfx_major_version.load(std::memory_order_acquire);
  if (cached >= 0) {
    return static_cast<uint32_t>(cached);
  }
  HMODULE module = GetModuleHandleW(kIntelMfxEncoderDllName);
  if (!module) {
    return std::nullopt;
  }
  std::vector<wchar_t> path(MAX_PATH, L'\0');
  for (;;) {
    const DWORD len = GetModuleFileNameW(module, path.data(),
                                         static_cast<DWORD>(path.size()));
    if (len == 0) {
      return std::nullopt;
    }
    if (len < path.size()) {
      break;
    }
    if (path.size() >= 32'768) {
      return std::nullopt;
    }
    path.resize(path.size() * 2, L'\0');
  }
  DWORD unused_handle = 0;
  const DWORD info_size =
      GetFileVersionInfoSizeW(path.data(), &unused_handle);
  if (info_size == 0) {
    return std::nullopt;
  }
  std::vector<uint8_t> version_data(info_size);
  if (!GetFileVersionInfoW(path.data(), 0, info_size, version_data.data())) {
    return std::nullopt;
  }
  VS_FIXEDFILEINFO* file_info = nullptr;
  UINT file_info_len = 0;
  if (!VerQueryValueW(version_data.data(), L"\\",
                      reinterpret_cast<LPVOID*>(&file_info),
                      &file_info_len) ||
      !file_info || file_info_len < sizeof(VS_FIXEDFILEINFO)) {
    return std::nullopt;
  }
  const uint32_t major =
      static_cast<uint32_t>((file_info->dwFileVersionMS >> 16) & 0xFFFFu);
  g_cached_intel_mfx_major_version.store(static_cast<int64_t>(major),
                                         std::memory_order_release);
  return major;
}
std::mutex g_bitrate_budget_mutex;
uint64_t g_aggregate_reserved_bitrate_bps = 0;
// Lock order: g_active_encoder_mutex, then the encoder's own mutex_. The
// preference itself is atomic so SetRates (holding mutex_) never needs the
// registration lock.
std::atomic<QualityPreference> g_quality_preference{QualityPreference{}};
std::mutex g_active_encoder_mutex;
// A worker can own one encoder per viewer.  Keeping only one pointer here
// meant that opening a second viewer silently orphaned the first encoder from
// quality updates (and made the global diagnostics describe whichever viewer
// initialized last).  Keep the registrations as a set so teardown and quality
// changes cover every live encoder without dereferencing a stale pointer.
std::set<MfH264Encoder*> g_active_encoders;
std::unordered_map<std::string, QualityPreference> g_pending_preferences;

uint32_t ReserveAggregateBitrate(uint32_t requested_bps,
                                 uint32_t previous_reservation_bps) {
  std::lock_guard lock(g_bitrate_budget_mutex);
  const uint32_t granted = ClampAggregateVideoBitrate(
      requested_bps, previous_reservation_bps,
      g_aggregate_reserved_bitrate_bps);
  // A denied resize leaves the caller's prior reservation intact. SetRates
  // likewise leaves reserved_bitrate_bps_ unchanged, so Release cannot later
  // subtract the same reservation from an unrelated peer a second time.
  if (granted == 0) return 0;
  if (g_aggregate_reserved_bitrate_bps >= previous_reservation_bps)
    g_aggregate_reserved_bitrate_bps -= previous_reservation_bps;
  else
    g_aggregate_reserved_bitrate_bps = 0;
  g_aggregate_reserved_bitrate_bps += granted;
  return granted;
}

void ReleaseAggregateBitrate(uint32_t reservation_bps) {
  if (reservation_bps == 0) return;
  std::lock_guard lock(g_bitrate_budget_mutex);
  g_aggregate_reserved_bitrate_bps =
      g_aggregate_reserved_bitrate_bps >= reservation_bps
          ? g_aggregate_reserved_bitrate_bps - reservation_bps
          : 0;
}

bool IsH264(const webrtc::SdpVideoFormat& format) {
  return _stricmp(format.name.c_str(), "H264") == 0;
}

bool HardwareEncoderAllowedByEnvironment() {
  // The production default remains vendor-neutral hardware preference. This
  // exact opt-in diagnostic override exercises the same signed worker's
  // Windows software MFT path without maintaining a second binary.
  wchar_t value[16]{};
  const DWORD length = GetEnvironmentVariableW(
      L"IMCODES_REMOTE_DESKTOP_ENCODER_MODE", value, std::size(value));
  return g_hardware_encoder_allowed.load() &&
         (length == 0 || length >= std::size(value) ||
          _wcsicmp(value, L"software") != 0);
}

bool HasAnnexBStartCode(const uint8_t* data, size_t size) {
  for (size_t index = 0; index + 4 < size; ++index) {
    if (data[index] == 0 && data[index + 1] == 0 && data[index + 2] == 1)
      return true;
    else if (index + 4 < size && data[index] == 0 && data[index + 1] == 0 &&
             data[index + 2] == 0 && data[index + 3] == 1)
      return true;
  }
  return false;
}

bool HasIdr(const uint8_t* data, size_t size) {
  for (size_t index = 0; index + 4 < size; ++index) {
    size_t prefix = 0;
    if (data[index] == 0 && data[index + 1] == 0 && data[index + 2] == 1)
      prefix = 3;
    else if (index + 4 < size && data[index] == 0 && data[index + 1] == 0 &&
             data[index + 2] == 0 && data[index + 3] == 1)
      prefix = 4;
    if (prefix && index + prefix < size &&
        (data[index + prefix] & 0x1f) == 5) {
      return true;
    }
  }
  return false;
}

int64_t SteadyNowMs() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(
             std::chrono::steady_clock::now().time_since_epoch())
      .count();
}

int64_t SteadyNowUs() {
  return std::chrono::duration_cast<std::chrono::microseconds>(
             std::chrono::steady_clock::now().time_since_epoch())
      .count();
}

VARIANT UInt32Variant(uint32_t value) {
  VARIANT variant;
  VariantInit(&variant);
  variant.vt = VT_UI4;
  variant.ulVal = value;
  return variant;
}

VARIANT BoolVariant(bool value) {
  VARIANT variant;
  VariantInit(&variant);
  variant.vt = VT_BOOL;
  variant.boolVal = value ? VARIANT_TRUE : VARIANT_FALSE;
  return variant;
}

// {4B2E3C9A-7E1D-4D4B-9C1B-2E57A6D41801}
constexpr GUID kNv12SampleLeaseGuid = {
    0x4b2e3c9a, 0x7e1d, 0x4d4b,
    {0x9c, 0x1b, 0x2e, 0x57, 0xa6, 0xd4, 0x18, 0x01}};
// {4B2E3C9A-7E1D-4D4B-9C1B-2E57A6D41802}
constexpr GUID kNv12BufferLeaseGuid = {
    0x4b2e3c9a, 0x7e1d, 0x4d4b,
    {0x9c, 0x1b, 0x2e, 0x57, 0xa6, 0xd4, 0x18, 0x02}};

int ClampMaxFps(int current_max_fps, int cap_fps) {
  if (cap_fps <= 0) return current_max_fps;
  if (current_max_fps <= 0 || current_max_fps > cap_fps) return cap_fps;
  return current_max_fps;
}

bool IsDeviceRemovedError(HRESULT hr) {
  if (hr == DXGI_ERROR_DEVICE_REMOVED || hr == DXGI_ERROR_DEVICE_RESET ||
      hr == DXGI_ERROR_DEVICE_HUNG) {
    return true;
  }
#ifdef MF_E_DXGI_DEVICE_NOT_FOUND
  if (hr == MF_E_DXGI_DEVICE_NOT_FOUND) return true;
#endif
  return false;
}

#ifndef D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_16_235
#define D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_16_235 1
#endif
#ifndef D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_0_255
#define D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_0_255 2
#endif

}  // namespace

int64_t MfH264Encoder::NowMs() const {
  return (test_hooks_ && test_hooks_->now_ms) ? test_hooks_->now_ms()
                                              : SteadyNowMs();
}

void MfH264Encoder::ResetHardwareStallCountersLocked() {
  hardware_stall_polls_ = 0;
  hardware_inputs_without_output_ = 0;
  hardware_output_stream_changes_ = 0;
  first_hardware_input_at_ms_ = 0;
  hardware_produced_output_ = false;
}

class Nv12GpuPool final
    : public std::enable_shared_from_this<Nv12GpuPool> {
 public:
  static constexpr size_t kMaxSlots = 8;
  static constexpr size_t kUnpooledSlot = static_cast<size_t>(-1);

  struct AcquiredSlot {
    ComPtr<ID3D11Texture2D> texture;
    ComPtr<ID3D11VideoProcessorOutputView> output_view;
    size_t slot_index = kUnpooledSlot;
    uint64_t generation = 0;
  };

  AcquiredSlot Acquire(ID3D11Device* device,
                       ID3D11VideoDevice* video_device,
                       ID3D11VideoProcessorEnumerator* vp_enum,
                       int width,
                       int height,
                       bool allow_stub_without_video_device = false) {
    const int even_width = width & ~1;
    const int even_height = height & ~1;
    if (!device || even_width < 2 || even_height < 2) {
      return {};
    }
    if (!allow_stub_without_video_device && (!video_device || !vp_enum)) {
      return {};
    }
    std::lock_guard<std::mutex> lock(mutex_);
    if (device_.Get() != device || width_ != even_width ||
        height_ != even_height ||
        stub_mode_ != allow_stub_without_video_device) {
      slots_.clear();
      device_ = device;
      width_ = even_width;
      height_ = even_height;
      stub_mode_ = allow_stub_without_video_device;
      ++generation_;
    }
    for (size_t index = 0; index < slots_.size(); ++index) {
      const bool has_required_view =
          allow_stub_without_video_device ||
          static_cast<bool>(slots_[index].output_view);
      if (!slots_[index].in_use && slots_[index].texture &&
          has_required_view) {
        slots_[index].in_use = true;
        return {slots_[index].texture, slots_[index].output_view, index,
                generation_};
      }
    }
    if (slots_.size() < kMaxSlots) {
      ComPtr<ID3D11Texture2D> texture;
      ComPtr<ID3D11VideoProcessorOutputView> output_view;
      if (!CreateSlotResources(device, video_device, vp_enum, even_width,
                               even_height, allow_stub_without_video_device,
                               &texture, &output_view)) {
        return {};
      }
      slots_.push_back({texture, output_view, true});
      return {std::move(texture), std::move(output_view), slots_.size() - 1,
              generation_};
    }
    // Strictly bounded at kMaxSlots; caller falls back cleanly when saturated.
    return {};
  }

  void ReleaseSlot(size_t slot_index, uint64_t generation) {
    if (slot_index == kUnpooledSlot) return;
    std::lock_guard<std::mutex> lock(mutex_);
    if (generation != generation_ || slot_index >= slots_.size()) return;
    slots_[slot_index].in_use = false;
  }

  size_t ActiveInUseCount() const {
    std::lock_guard<std::mutex> lock(mutex_);
    size_t count = 0;
    for (const auto& slot : slots_) {
      if (slot.in_use) ++count;
    }
    return count;
  }

  size_t PoolSize() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return slots_.size();
  }

 private:
  struct Slot {
    ComPtr<ID3D11Texture2D> texture;
    ComPtr<ID3D11VideoProcessorOutputView> output_view;
    bool in_use = false;
  };

  static bool CreateSlotResources(
      ID3D11Device* device,
      ID3D11VideoDevice* video_device,
      ID3D11VideoProcessorEnumerator* vp_enum,
      int width,
      int height,
      bool allow_stub_without_video_device,
      ComPtr<ID3D11Texture2D>* out_texture,
      ComPtr<ID3D11VideoProcessorOutputView>* out_view) {
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = static_cast<UINT>(width);
    desc.Height = static_cast<UINT>(height);
    desc.MipLevels = 1;
    desc.ArraySize = 1;
    desc.Format = DXGI_FORMAT_NV12;
    desc.SampleDesc.Count = 1;
    desc.Usage = D3D11_USAGE_DEFAULT;
    desc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
    desc.CPUAccessFlags = 0;
    desc.MiscFlags = 0;
    ComPtr<ID3D11Texture2D> texture;
    if (FAILED(device->CreateTexture2D(&desc, nullptr, &texture))) {
      if (!allow_stub_without_video_device) {
        return false;
      }
      // On headless WARP devices without NV12 render-target texture support,
      // test-stub mode falls back to BGRA so pooled ID3D11Texture2D /
      // MFCreateDXGISurfaceBuffer / Nv12SampleLease lifecycle still runs real.
      desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
      if (FAILED(device->CreateTexture2D(&desc, nullptr, &texture))) {
        return false;
      }
    }
    if (allow_stub_without_video_device) {
      *out_texture = std::move(texture);
      out_view->Reset();
      return true;
    }
    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC view_desc{};
    view_desc.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
    view_desc.Texture2D.MipSlice = 0;
    ComPtr<ID3D11VideoProcessorOutputView> view;
    if (FAILED(video_device->CreateVideoProcessorOutputView(
            texture.Get(), vp_enum, &view_desc, &view))) {
      return false;
    }
    *out_texture = std::move(texture);
    *out_view = std::move(view);
    return true;
  }

  mutable std::mutex mutex_;
  ComPtr<ID3D11Device> device_;
  int width_ = 0;
  int height_ = 0;
  bool stub_mode_ = false;
  uint64_t generation_ = 0;
  std::vector<Slot> slots_;
};

namespace {

class Nv12SampleLease final : public IUnknown {
 public:
  Nv12SampleLease(std::weak_ptr<Nv12GpuPool> pool,
                  size_t slot_index,
                  uint64_t generation)
      : pool_(std::move(pool)),
        slot_index_(slot_index),
        generation_(generation) {}

  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid,
                                           void** ppv_object) override {
    if (!ppv_object) return E_POINTER;
    if (riid == IID_IUnknown) {
      *ppv_object = static_cast<IUnknown*>(this);
      AddRef();
      return S_OK;
    }
    *ppv_object = nullptr;
    return E_NOINTERFACE;
  }

  ULONG STDMETHODCALLTYPE AddRef() override {
    return ref_count_.fetch_add(1, std::memory_order_relaxed) + 1;
  }

  ULONG STDMETHODCALLTYPE Release() override {
    const ULONG next =
        ref_count_.fetch_sub(1, std::memory_order_acq_rel) - 1;
    if (next == 0) delete this;
    return next;
  }

 private:
  ~Nv12SampleLease() {
    if (auto pool = pool_.lock()) {
      pool->ReleaseSlot(slot_index_, generation_);
    }
  }

  std::atomic<ULONG> ref_count_{1};
  std::weak_ptr<Nv12GpuPool> pool_;
  const size_t slot_index_;
  const uint64_t generation_;
};

}  // namespace

MfH264RuntimeDiagnostics GetMfH264RuntimeDiagnostics() {
  std::lock_guard lock(g_diagnostics_mutex);
  return g_diagnostics;
}

std::size_t GetMfH264ActiveEncoderCount() {
  std::lock_guard lock(g_active_encoder_mutex);
  return g_active_encoders.size();
}

std::optional<MfH264RuntimeDiagnostics>
GetMfH264RuntimeDiagnosticsForSession(std::string_view session_id) {
  std::lock_guard<std::mutex> active(g_active_encoder_mutex);
  for (MfH264Encoder* encoder : g_active_encoders) {
    if (encoder == nullptr || encoder->session_id() != session_id) continue;
    const MfH264RuntimeDiagnostics diagnostics = encoder->GetRuntimeDiagnostics();
    return diagnostics.initialized ? std::optional(diagnostics) : std::nullopt;
  }
  return std::nullopt;
}

MfH264QualityDecision EvaluateMfH264QualityDecision(
    const std::optional<MfH264RuntimeDiagnostics>& own,
    const imcodes::remote_desktop::common::QualitySelection& selection,
    std::size_t active_encoder_count,
    bool closed) noexcept {
  MfH264QualityDecision decision;
  if (!own) {
    decision.accepted = !closed;
    return decision;
  }
  decision.has_encoder_bitrate = true;
  decision.encoder_bitrate_bps = own->bitrate_bps;
  const bool dims_match =
      own->width == static_cast<int>(selection.encoded_pixels.width) &&
      own->height == static_cast<int>(selection.encoded_pixels.height);
  const bool fps_match = own->fps == static_cast<int>(selection.frame_rate);
  const bool bitrate_match = own->bitrate_bps == selection.bitrate_bps;
  const bool exact =
      own->preset == selection.preset_id && dims_match && fps_match &&
      bitrate_match;
  decision.accepted = exact || (active_encoder_count > 1 && !closed);
  if (!decision.accepted && !closed) {
    // 1. Exact pre-cap / post-cap pair match from SelectQuality (both direct
    //    reserved target and preference-floor probed target) vs
    //    SelectEffectiveQualityLocked handles coupled dimension/FPS/bitrate
    //    shifts (e.g. 2160p30 -> 1080p60 under SW maxHeight=1080,
    //    50M -> 25M under SW maxBitrate, or reserved=30M/SW=25M/floor=50M)
    //    while rejecting an encoder that did not actually reach the expected
    //    capped rung.
    const bool matches_expected_own =
        own->has_expected_capped_selection &&
        own->preset == own->expected_capped_preset &&
        own->width == own->expected_capped_width &&
        own->height == own->expected_capped_height &&
        own->fps == own->expected_capped_fps &&
        own->bitrate_bps == own->expected_capped_bitrate_bps;
    const bool matches_uncapped_selection =
        own->has_uncapped_selection &&
        own->uncapped_preset == selection.preset_id &&
        own->uncapped_width ==
            static_cast<int>(selection.encoded_pixels.width) &&
        own->uncapped_height ==
            static_cast<int>(selection.encoded_pixels.height) &&
        own->uncapped_fps == static_cast<int>(selection.frame_rate) &&
        own->uncapped_bitrate_bps == selection.bitrate_bps;
    const bool matches_probed_uncapped_selection =
        own->has_probed_uncapped_selection &&
        own->probed_uncapped_preset == selection.preset_id &&
        own->probed_uncapped_width ==
            static_cast<int>(selection.encoded_pixels.width) &&
        own->probed_uncapped_height ==
            static_cast<int>(selection.encoded_pixels.height) &&
        own->probed_uncapped_fps == static_cast<int>(selection.frame_rate) &&
        own->probed_uncapped_bitrate_bps == selection.bitrate_bps;
    const bool matches_expected_cap_pair =
        matches_expected_own &&
        (matches_uncapped_selection || matches_probed_uncapped_selection);
    // 2. Transport proactively probes up to viewer_preference_.minimum_bitrate_bps
    //    before network BWE / SetRates catches up to own->reserved_bitrate_bps.
    //    When PublishDiagnostics() emitted an expected capped rung for a
    //    non-legacy encoder, require the encoder to actually match it so a
    //    missed coupled cap (e.g. 1080p30 vs 1080p60) is still rejected.
    const bool bitrate_probe_lag =
        own->preference_enforce_bitrate_floor &&
        own->reserved_bitrate_bps > 0 &&
        own->bitrate_bps == own->reserved_bitrate_bps &&
        own->preference_minimum_bitrate_bps > own->reserved_bitrate_bps &&
        selection.bitrate_bps == own->preference_minimum_bitrate_bps &&
        (!own->has_expected_capped_selection || own->legacy_intel_in_place ||
         matches_expected_own);
    // 3. Effective FPS cap (legacy Intel <= 60, hardware_max_fps_, or
    //    software_max_fps_ / kSoftwareEncoderMaxFps) intentionally clamps FPS.
    const bool fps_capped_mismatch =
        own->effective_max_fps > 0 &&
        static_cast<int>(selection.frame_rate) > own->effective_max_fps &&
        own->fps <= own->effective_max_fps;
    const bool bitrate_ok = bitrate_match || bitrate_probe_lag;
    // 4. Legacy Intel (< 7.0) keeps active dimensions in place across viewer
    //    quality switches; only defer mismatches explained by retained
    //    dimensions, FPS cap, or bitrate probe lag (never swallow unrelated
    //    steady-state bitrate faults like 6 Mbps vs 4 Mbps).
    const bool legacy_in_place_mismatch =
        own->legacy_intel_in_place && bitrate_ok &&
        (!dims_match || fps_capped_mismatch);
    const bool standalone_fps_cap_mismatch =
        !own->has_expected_capped_selection &&
        bitrate_ok && fps_capped_mismatch && dims_match;
    decision.deferred = own->reconfigure_pending || matches_expected_cap_pair ||
                        bitrate_probe_lag || legacy_in_place_mismatch ||
                        standalone_fps_cap_mismatch;
  }
  return decision;
}

void DisqualifyHardwareEncoderForProcess() {
  g_hardware_encoder_allowed = false;
}

bool RequestSoftwareFallbackForSession(std::string_view session_id) {
  if (session_id.empty()) return false;
  std::lock_guard<std::mutex> active(g_active_encoder_mutex);
  bool requested = false;
  for (MfH264Encoder* encoder : g_active_encoders) {
    if (encoder == nullptr || encoder->session_id() != session_id) continue;
    if (encoder->RequestSoftwareFallbackIfHardware()) {
      requested = true;
    }
  }
  return requested;
}

std::optional<MfH264SoftwareFallbackStatus>
GetMfH264SoftwareFallbackStatusForSession(std::string_view session_id) {
  if (session_id.empty()) return std::nullopt;
  std::lock_guard<std::mutex> lock(g_fallback_status_mutex);
  const auto it = g_session_fallback_status.find(std::string(session_id));
  if (it == g_session_fallback_status.end()) return std::nullopt;
  return it->second;
}

void ClearMfH264SoftwareFallbackStatusForSession(std::string_view session_id) {
  if (session_id.empty()) return;
  std::lock_guard<std::mutex> lock(g_fallback_status_mutex);
  g_session_fallback_status.erase(std::string(session_id));
}

MfH264Encoder::MfH264Encoder(bool prefer_hardware, std::string session_id)
    : prefer_hardware_(prefer_hardware), session_id_(std::move(session_id)) {}
MfH264Encoder::~MfH264Encoder() {
  Release();
}

void SetMfH264QualityPreference(const QualityPreference& preference) noexcept {
  // The pinned libwebrtc toolchain compiles this target with exceptions
  // disabled. This boundary and the operations it invokes are non-throwing.
  g_quality_preference.store(preference);
  std::lock_guard<std::mutex> active(g_active_encoder_mutex);
  // Preserve the historical single-viewer behaviour, but never fan one
  // viewer's relay cap/preset into another viewer's encoder.  With multiple
  // encoders, each one follows its own libwebrtc SetRates target below.
  if (g_active_encoders.size() == 1) {
    MfH264Encoder* encoder = *g_active_encoders.begin();
    if (encoder != nullptr) encoder->ApplyQualityPreference(preference);
  }
}

void SetMfH264QualityPreferenceForSession(
    std::string_view session_id,
    const QualityPreference& preference) noexcept {
  if (session_id.empty()) {
    SetMfH264QualityPreference(preference);
    return;
  }
  std::lock_guard<std::mutex> active(g_active_encoder_mutex);
  const std::string key(session_id);
  g_pending_preferences[key] = preference;
  for (MfH264Encoder* encoder : g_active_encoders) {
    if (encoder == nullptr || encoder->session_id() != key) continue;
    encoder->ApplyQualityPreference(preference);
    g_pending_preferences.erase(key);
    break;
  }
}

QualityPreference MfH264Encoder::EffectiveQualityPreferenceLocked(
    bool software_limits) const {
  QualityPreference pref =
      session_id_.empty() ? g_quality_preference.load() : preference_;
  if (software_limits || hardware_resolution_capped_ ||
      (initialized_ && !hardware_)) {
    if (pref.max_height <= 0 ||
        pref.max_height > kSoftwareEncoderMaxHeight) {
      pref.max_height = kSoftwareEncoderMaxHeight;
    }
  }
  const bool apply_software_limits =
      software_limits || (initialized_ && !hardware_);
  if (apply_software_limits) {
    const int sw_fps_cap =
        software_max_fps_ > 0
            ? std::min(software_max_fps_, kSoftwareEncoderMaxFps)
            : kSoftwareEncoderMaxFps;
    pref.max_fps = ClampMaxFps(pref.max_fps, sw_fps_cap);
    if (pref.max_bitrate_bps == 0) {
      pref.enforce_bitrate_floor = false;
    }
    if (pref.max_bitrate_bps == 0 ||
        pref.max_bitrate_bps > kSoftwareEncoderMaxBitrateBps) {
      pref.max_bitrate_bps = kSoftwareEncoderMaxBitrateBps;
    }
  } else {
    const bool probe_legacy_intel_hw = IsLegacyIntelHardwareMft(
        initialized_ ? hardware_
                     : (prefer_hardware_ && !hardware_disqualified_),
        ProbeIntelMfxMftMajorVersionLocked());
    if (probe_legacy_intel_hw) {
      const int legacy_fps_cap =
          hardware_max_fps_ > 0
              ? std::min(hardware_max_fps_, kLegacyIntelHardwareMftMaxFps)
              : kLegacyIntelHardwareMftMaxFps;
      pref.max_fps = ClampMaxFps(pref.max_fps, legacy_fps_cap);
    } else if (hardware_max_fps_ > 0) {
      pref.max_fps = ClampMaxFps(pref.max_fps, hardware_max_fps_);
    }
  }
  return pref;
}

QualitySelection MfH264Encoder::SelectEffectiveQualityLocked(
    uint32_t target_bps,
    bool software_limits) const {
  QualitySelection selected =
      SelectQuality(target_bps, source_width_, source_height_,
                    EffectiveQualityPreferenceLocked(software_limits));
  if (software_limits || (initialized_ && !hardware_)) {
    const EncodeSize capped =
        ClampSoftwareEncodeDimensions(selected.width, selected.height);
    selected.width = capped.width;
    selected.height = capped.height;
  }
  return selected;
}

void MfH264Encoder::ApplySoftwareResolutionCapLocked() {
  const EncodeSize capped = ClampSoftwareEncodeDimensions(width_, height_);
  width_ = capped.width;
  height_ = capped.height;
  const int sw_fps_cap =
      software_max_fps_ > 0
          ? std::min(software_max_fps_, kSoftwareEncoderMaxFps)
          : kSoftwareEncoderMaxFps;
  fps_ = std::min(fps_, sw_fps_cap);
  bitrate_bps_ = std::min(bitrate_bps_, kSoftwareEncoderMaxBitrateBps);
  quality_.width = width_;
  quality_.height = height_;
  quality_.fps = fps_;
  quality_.bitrate_bps = bitrate_bps_;
}

void MfH264Encoder::ApplyEffectiveQualitySelectionLocked(
    const QualitySelection& next) {
  const bool in_software_mode = initialized_ && !hardware_;
  const uint32_t bounded_bitrate =
      in_software_mode
          ? std::min(next.bitrate_bps, kSoftwareEncoderMaxBitrateBps)
          : next.bitrate_bps;
  const bool keep_legacy_hw_in_place =
      initialized_ && transform_ && hardware_ &&
      !ShouldRecreateHardwareMftForQualityChange(
          hardware_, ProbeIntelMfxMftMajorVersionLocked());
  if (keep_legacy_hw_in_place) {
    // Legacy Intel MFTs (< 7.0) leak QuickSync sessions / deadlock inside
    // libmfxhw64.dll across teardown/recreate on resolution switches. Keep the
    // active hardware transform alive at its current dimensions, cap FPS at
    // <= 60, and update GOP/bitrate in place.
    const int legacy_fps_cap =
        hardware_max_fps_ > 0
            ? std::min(hardware_max_fps_, kLegacyIntelHardwareMftMaxFps)
            : kLegacyIntelHardwareMftMaxFps;
    const int target_fps = std::min(next.fps, legacy_fps_cap);
    const bool fps_changed = target_fps != fps_;
    const bool resolution_changed =
        next.width != width_ || next.height != height_;
    bitrate_bps_ = bounded_bitrate;
    if (!resolution_changed) {
      quality_.id = next.id;
    }
    quality_.width = width_;
    quality_.height = height_;
    quality_.fps = target_fps;
    quality_.bitrate_bps = bounded_bitrate;
    if (fps_changed) {
      fps_ = target_fps;
      VARIANT gop = UInt32Variant(static_cast<uint32_t>(fps_ * 2));
      SetCodecValue(CODECAPI_AVEncMPVGOPSize, gop);
      VariantClear(&gop);
      SyncHighResolutionTimerLocked();
    }
    const uint32_t dynamic_bitrate = ComputeDynamicMftMeanBitrateBps(
        bitrate_bps_, configured_mft_fps_, fps_, kMaxViewerVideoBitrateBps);
    VARIANT bitrate = UInt32Variant(dynamic_bitrate);
    SetCodecValue(CODECAPI_AVEncCommonMeanBitRate, bitrate);
    VariantClear(&bitrate);
    PublishDiagnostics();
    return;
  }

  const bool resolution_changed =
      next.width != width_ || next.height != height_;
  const bool fps_changed = next.fps != fps_;
  const bool can_update_fps_in_place =
      initialized_ && transform_ && !resolution_changed &&
      !stream_change_reconfigure_pending_;
  reconfigure_pending_ = stream_change_reconfigure_pending_ ||
                         resolution_changed ||
                         (fps_changed && !can_update_fps_in_place);
  bitrate_bps_ = bounded_bitrate;
  if (reconfigure_pending_) {
    // Do not overwrite active width_/height_/fps_ or push a mean bitrate
    // scaled against the pending FPS onto the old transform before
    // Reconfigure() rebuilds it. Reconfigure() re-derives the latest target
    // from SelectEffectiveQualityLocked().
    quality_.bitrate_bps = bounded_bitrate;
    PublishDiagnostics();
    return;
  }
  quality_ = next;
  quality_.bitrate_bps = bounded_bitrate;
  if (can_update_fps_in_place) {
    fps_ = next.fps;
    if (fps_changed) {
      VARIANT gop = UInt32Variant(static_cast<uint32_t>(fps_ * 2));
      SetCodecValue(CODECAPI_AVEncMPVGOPSize, gop);
      VariantClear(&gop);
      SyncHighResolutionTimerLocked();
    }
  }
  const uint32_t max_mean_bitrate = in_software_mode
                                        ? kSoftwareEncoderMaxBitrateBps
                                        : kMaxViewerVideoBitrateBps;
  const uint32_t dynamic_bitrate = ComputeDynamicMftMeanBitrateBps(
      bitrate_bps_, configured_mft_fps_, fps_, max_mean_bitrate);
  VARIANT bitrate = UInt32Variant(dynamic_bitrate);
  SetCodecValue(CODECAPI_AVEncCommonMeanBitRate, bitrate);
  VariantClear(&bitrate);
  PublishDiagnostics();
}

void MfH264Encoder::ApplyQualityPreference(const QualityPreference& preference) {
  std::lock_guard<std::mutex> lock(mutex_);
  preference_ = preference;
  if (!initialized_) return;
  const QualitySelection next = SelectEffectiveQualityLocked(
      reserved_bitrate_bps_ > 0 ? reserved_bitrate_bps_ : bitrate_bps_,
      !hardware_);
  ApplyEffectiveQualitySelectionLocked(next);
}

bool MfH264Encoder::RequestSoftwareFallbackIfHardware() {
  std::lock_guard<std::mutex> lock(mutex_);
  if (!initialized_ || !hardware_) return false;
  if (software_fallback_requested_.load(std::memory_order_acquire) &&
      software_fallback_state_ == SoftwareFallbackState::kPending) {
    return true;
  }
  software_fallback_requested_.store(true, std::memory_order_release);
  software_fallback_state_ = SoftwareFallbackState::kPending;
  software_fallback_seq_ =
      g_next_software_fallback_seq.fetch_add(1, std::memory_order_relaxed) + 1;
  RecordSessionSoftwareFallbackStatus(session_id_, software_fallback_state_,
                                      software_fallback_seq_, initialized_,
                                      hardware_);
  PublishDiagnostics();
  return true;
}

int MfH264Encoder::InitEncode(const webrtc::VideoCodec* codec_settings,
                              const Settings& settings) {
  // A quality ladder may publish its per-session preference before WebRTC
  // asks the factory to initialize this encoder.  Consume that pending value
  // before InitEncodeLocked selects the first rung; otherwise the encoder
  // would briefly initialize at the worker default and only pick up the
  // viewer's relay cap on a later SetRates callback.
  if (!session_id_.empty()) {
    std::lock_guard<std::mutex> active(g_active_encoder_mutex);
    const auto pending = g_pending_preferences.find(session_id_);
    if (pending != g_pending_preferences.end()) {
      preference_ = pending->second;
      g_pending_preferences.erase(pending);
    }
  }
  int result;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    result = InitEncodeLocked(codec_settings, settings);
  }
  if (result == WEBRTC_VIDEO_CODEC_OK) {
    // Registered outside mutex_ to keep the g_active_encoder_mutex -> mutex_
    // lock order; SetMfH264QualityPreference relies on it.
    std::lock_guard<std::mutex> active(g_active_encoder_mutex);
    g_active_encoders.insert(this);
  }
  return result;
}

int MfH264Encoder::InitEncodeLocked(const webrtc::VideoCodec* codec_settings,
                                    const Settings&) {
  if (!codec_settings || codec_settings->codecType != webrtc::kVideoCodecH264 ||
      codec_settings->width < 64 || codec_settings->height < 64 ||
      codec_settings->width > 4096 || codec_settings->height > 4096) {
    return WEBRTC_VIDEO_CODEC_ERR_PARAMETER;
  }
  ReleaseTransformLocked(/*drain_output=*/false);
  ReleaseVideoProcessorLocked();
  ResetD3D11PipelineLocked();
  scaled_i420_ = nullptr;
  d3d11_zero_copy_disqualified_ = false;
  d3d11_zero_copy_frames_ = 0;
  cpu_fallback_frames_ = 0;
  consecutive_slow_hardware_frames_ = 0;
  hardware_resolution_capped_ = false;
  hardware_max_fps_ = 0;
  software_max_fps_ = 0;
  source_width_ = codec_settings->width & ~1;
  source_height_ = codec_settings->height & ~1;
  ReleaseAggregateBitrate(reserved_bitrate_bps_);
  reserved_bitrate_bps_ = ReserveAggregateBitrate(
      codec_settings->startBitrate * 1000u, 0);
  if (reserved_bitrate_bps_ == 0) return WEBRTC_VIDEO_CODEC_MEMORY;
  const bool attempted_hardware =
      ShouldAttemptHardwareEncoder(prefer_hardware_, hardware_disqualified_);
  quality_ = SelectEffectiveQualityLocked(reserved_bitrate_bps_,
                                          !attempted_hardware);
  bitrate_bps_ = quality_.bitrate_bps;
  width_ = quality_.width;
  height_ = quality_.height;
  fps_ = quality_.fps;
  initialized_ = attempted_hardware && ConfigureEncoderForQualityLocked(true);
  if (!initialized_) {
    if (attempted_hardware) {
      hardware_disqualified_ = true;
      DisqualifyHardwareEncoderForProcess();
    }
    ReleaseTransformLocked(/*drain_output=*/false);
    ReleaseVideoProcessorLocked();
    ResetD3D11PipelineLocked();
    scaled_i420_ = nullptr;
    quality_ = SelectEffectiveQualityLocked(reserved_bitrate_bps_, true);
    bitrate_bps_ = quality_.bitrate_bps;
    width_ = quality_.width;
    height_ = quality_.height;
    fps_ = quality_.fps;
    initialized_ = ConfigureEncoderForQualityLocked(false);
  }
  if (!initialized_) {
    ReleaseAggregateBitrate(reserved_bitrate_bps_);
    reserved_bitrate_bps_ = 0;
  }
  SyncHighResolutionTimerLocked();
  force_keyframe_ = true;
  reconfigure_pending_ = false;
  stream_change_reconfigure_pending_ = false;
  software_fallback_requested_.store(false, std::memory_order_release);
  software_fallback_state_ = SoftwareFallbackState::kNone;
  software_fallback_seq_ = 0;
  RecordSessionSoftwareFallbackStatus(session_id_, software_fallback_state_,
                                      software_fallback_seq_, initialized_,
                                      hardware_);
  last_encoded_timestamp_us_ = 0;
  performance_ = {};
  PublishDiagnostics();
  return initialized_ ? WEBRTC_VIDEO_CODEC_OK : WEBRTC_VIDEO_CODEC_ERROR;
}

int32_t MfH264Encoder::RegisterEncodeCompleteCallback(
    webrtc::EncodedImageCallback* callback) {
  std::lock_guard<std::mutex> lock(mutex_);
  callback_ = callback;
  return WEBRTC_VIDEO_CODEC_OK;
}

int32_t MfH264Encoder::Release() {
  {
    // Unregister before tearing down so a concurrent preference update can
    // never reach an encoder that is going away.
    std::lock_guard<std::mutex> active(g_active_encoder_mutex);
    g_active_encoders.erase(this);
  }
  std::lock_guard<std::mutex> lock(mutex_);
  ReleaseTransformLocked(/*drain_output=*/CanDrainTransformLocked());
  ReleaseVideoProcessorLocked();
  ReleaseAggregateBitrate(reserved_bitrate_bps_);
  reserved_bitrate_bps_ = 0;
  ResetD3D11PipelineLocked();
  scaled_i420_ = nullptr;
  consecutive_slow_hardware_frames_ = 0;
  hardware_ = false;
  hardware_resolution_capped_ = false;
  hardware_max_fps_ = 0;
  software_max_fps_ = 0;
  reconfigure_pending_ = false;
  stream_change_reconfigure_pending_ = false;
  software_fallback_requested_.store(false, std::memory_order_release);
  last_encoded_timestamp_us_ = 0;
  SyncHighResolutionTimerLocked();
  PublishDiagnostics();
  return WEBRTC_VIDEO_CODEC_OK;
}

int32_t MfH264Encoder::Encode(
    const webrtc::VideoFrame& frame,
    const std::vector<webrtc::VideoFrameType>* frame_types) {
  std::lock_guard<std::mutex> lock(mutex_);
  if (!initialized_ || !transform_ || !callback_)
    return WEBRTC_VIDEO_CODEC_UNINITIALIZED;
  const auto& buffer = frame.video_frame_buffer();
  if (!buffer || buffer->width() != source_width_ ||
      buffer->height() != source_height_) {
    return WEBRTC_VIDEO_CODEC_ERR_PARAMETER;
  }
  if (reconfigure_pending_ && !Reconfigure())
    return WEBRTC_VIDEO_CODEC_ERROR;
  if (software_fallback_requested_.exchange(false, std::memory_order_acq_rel)) {
    if (hardware_) {
      const bool ok = ActivateSoftwareFallbackLocked(
          "session media stall software fallback",
          /*blacklist_hardware=*/false);
      software_fallback_state_ =
          ok ? SoftwareFallbackState::kSucceeded
             : SoftwareFallbackState::kFailed;
      RecordSessionSoftwareFallbackStatus(session_id_, software_fallback_state_,
                                          software_fallback_seq_, initialized_,
                                          hardware_);
      PublishDiagnostics();
      if (!ok) {
        return WEBRTC_VIDEO_CODEC_ERROR;
      }
    } else if (software_fallback_state_ == SoftwareFallbackState::kPending) {
      software_fallback_state_ = SoftwareFallbackState::kSucceeded;
      RecordSessionSoftwareFallbackStatus(session_id_, software_fallback_state_,
                                          software_fallback_seq_, initialized_,
                                          hardware_);
      PublishDiagnostics();
    }
  }
  const int64_t frame_timestamp_us = frame.timestamp_us();
  if (ShouldThrottleEncodedFrameInterval(
          frame_timestamp_us, last_encoded_timestamp_us_, fps_)) {
    if (async_ && !pending_.empty()) {
      bool pumped = true;
      const int drained = PumpAndDrainAsyncLocked(1, &pumped);
      if (!pumped || drained != WEBRTC_VIDEO_CODEC_OK) {
        return RecoverAfterDrainFailureLocked(
                   pumped, /*force_d3d11_recovery=*/false,
                   "async/drain error while D3D11 bound",
                   "async/drain failed")
                   ? WEBRTC_VIDEO_CODEC_OK
                   : WEBRTC_VIDEO_CODEC_ERROR;
      }
    }
    return WEBRTC_VIDEO_CODEC_OK;
  }
  if (hardware_ &&
      HardwareEncoderThroughputShouldFallback(
          consecutive_slow_hardware_frames_) &&
      !FallbackToSoftware("sustained encode time exceeded frame budget")) {
    return WEBRTC_VIDEO_CODEC_ERROR;
  }
  const int64_t encode_start_us = SteadyNowUs();
  ++performance_.encode_calls;
  if (async_) {
    bool pumped = true;
    const int drained = PumpAndDrainAsyncLocked(1, &pumped);
    if (!pumped || drained != WEBRTC_VIDEO_CODEC_OK) {
      if (!RecoverAfterDrainFailureLocked(
              pumped, /*force_d3d11_recovery=*/false,
              "async/drain error while D3D11 bound",
              "async/drain failed")) {
        return WEBRTC_VIDEO_CODEC_ERROR;
      }
    }
  } else if (hardware_ && !pending_.empty() &&
             (!EncoderQueueHasCapacity(pending_.size(), kMaxEncoderQueueFrames) ||
              IsHardwareFirstOutputOverdue(first_hardware_input_at_ms_,
                                           NowMs()))) {
    if (DrainOutput() != WEBRTC_VIDEO_CODEC_OK) {
      if (!RecoverAfterDrainFailureLocked(
              /*async_pumped=*/true, /*force_d3d11_recovery=*/false,
              "sync drain error while D3D11 bound",
              "sync drain failed")) {
        return WEBRTC_VIDEO_CODEC_ERROR;
      }
    }
  }
  const int64_t now_ms = NowMs();
  if (hardware_ && first_hardware_input_at_ms_ == 0) {
    first_hardware_input_at_ms_ = std::max<int64_t>(1, now_ms);
  }
  const HardwareStallAction pre_input_stall_action =
      EvaluateHardwareNoErrorStallAction(
          hardware_, hardware_produced_output_, first_hardware_input_at_ms_,
          now_ms, pending_.size(), hardware_stall_polls_,
          kMaxEncoderQueueFrames);
  if (pre_input_stall_action == HardwareStallAction::kFallback &&
      !FallbackToSoftware("stalled or exceeded bounded queue")) {
    return WEBRTC_VIDEO_CODEC_ERROR;
  }
  if (pre_input_stall_action ==
          HardwareStallAction::kDropInputWaitForOutput ||
      !EncoderQueueHasCapacity(pending_.size(), kMaxEncoderQueueFrames)) {
    return WEBRTC_VIDEO_CODEC_OK;
  }
  bool upstream_requested_keyframe = false;
  if (frame_types) {
    upstream_requested_keyframe =
        std::find(frame_types->begin(), frame_types->end(),
                  webrtc::VideoFrameType::kVideoFrameKey) != frame_types->end();
  }
  bool requested_keyframe =
      EncoderKeyFrameRequested(force_keyframe_, upstream_requested_keyframe);
  if (requested_keyframe) RequestKeyFrame();

  const int64_t sample_time = frame.timestamp_us() * 10;
  const int64_t sample_duration = 10'000'000LL / std::max(1, fps_);
  ComPtr<IMFSample> sample;
  D3D11TextureBufferInterface* d3d11_native = nullptr;
  if (buffer->type() == webrtc::VideoFrameBuffer::Type::kNative &&
      buffer->storage_representation() == kD3D11TextureBufferStorageTag) {
    d3d11_native = static_cast<D3D11TextureBufferInterface*>(buffer.get());
  }

  bool used_d3d11_zero_copy = false;
  webrtc::scoped_refptr<webrtc::I420BufferInterface> cached_cpu_i420;
  const int64_t conversion_start_us = SteadyNowUs();
  if (d3d11_native && d3d11_native->rotation_degrees() == 0 &&
      EnsureD3D11PipelineForFrameLocked(*d3d11_native)) {
    bool device_lost = false;
    if (ConvertD3D11FrameLocked(*d3d11_native, sample_time, sample_duration,
                                sample.ReleaseAndGetAddressOf(),
                                &device_lost)) {
      used_d3d11_zero_copy = true;
    } else {
      const bool pool_saturated =
          !device_lost && nv12_gpu_pool_ &&
          nv12_gpu_pool_->ActiveInUseCount() >= Nv12GpuPool::kMaxSlots;
      if (device_lost || !pool_saturated) {
        if (!RecoverFromD3D11FailureLocked(
                device_lost, "hardware MFT failed after D3D11 conversion",
                /*permanently_disable_d3d11=*/!device_lost)) {
          performance_.conversion_us += SteadyNowUs() - conversion_start_us;
          return WEBRTC_VIDEO_CODEC_ERROR;
        }
      }
      requested_keyframe = true;
      RequestKeyFrame();
    }
  }
  if (!used_d3d11_zero_copy) {
    cached_cpu_i420 = buffer->ToI420();
    if (!cached_cpu_i420) {
      performance_.conversion_us += SteadyNowUs() - conversion_start_us;
      // If a transient GPU device reset prevented lazy readback of a native
      // frame, drop cleanly rather than terminating the codec or blacklisting HW.
      return d3d11_native ? WEBRTC_VIDEO_CODEC_OK
                          : WEBRTC_VIDEO_CODEC_ERR_PARAMETER;
    }
    if (cached_cpu_i420->width() != source_width_ ||
        cached_cpu_i420->height() != source_height_) {
      performance_.conversion_us += SteadyNowUs() - conversion_start_us;
      return WEBRTC_VIDEO_CODEC_ERR_PARAMETER;
    }
    const bool converted =
        ConvertFrame(*cached_cpu_i420, sample_time, sample_duration,
                     sample.ReleaseAndGetAddressOf());
    if (!converted) {
      performance_.conversion_us += SteadyNowUs() - conversion_start_us;
      return WEBRTC_VIDEO_CODEC_ERROR;
    }
  }
  performance_.conversion_us += SteadyNowUs() - conversion_start_us;

  if (!transform_) return WEBRTC_VIDEO_CODEC_ERROR;
  IMFTransform* sample_transform = transform_.Get();
  int sample_width = width_;
  int sample_height = height_;
  bool sample_pipeline_mismatch_dropped = false;
  const auto sync_sample_to_pipeline = [&]() {
    const bool stale_d3d11 = used_d3d11_zero_copy && !d3d11_zero_copy_active_;
    const bool pipeline_changed = sample_transform != transform_.Get() ||
                                  sample_width != width_ ||
                                  sample_height != height_;
    if (!stale_d3d11 && !pipeline_changed) return true;
    if (!cached_cpu_i420) cached_cpu_i420 = buffer->ToI420();
    used_d3d11_zero_copy = false;
    if (!cached_cpu_i420) {
      sample.Reset();
      sample_pipeline_mismatch_dropped = d3d11_native != nullptr;
      return false;
    }
    if (cached_cpu_i420->width() != source_width_ ||
        cached_cpu_i420->height() != source_height_ ||
        !ConvertFrame(*cached_cpu_i420, sample_time, sample_duration,
                      sample.ReleaseAndGetAddressOf())) {
      sample.Reset();
      return false;
    }
    sample_transform = transform_.Get();
    sample_width = width_;
    sample_height = height_;
    requested_keyframe = true;
    RequestKeyFrame();
    return true;
  };
  HRESULT hr = S_OK;
  const auto wait_for_async_input = [this](size_t attempts) {
    const int64_t wait_start_us = SteadyNowUs();
    const bool ready = WaitForAsyncInput(attempts);
    performance_.input_wait_us += SteadyNowUs() - wait_start_us;
    return ready;
  };
  if (async_ && !wait_for_async_input(20)) {
    if (d3d11_zero_copy_active_ || used_d3d11_zero_copy) {
      const bool device_lost =
          IsDeviceRemovedError(last_async_error_hr_) ||
          (d3d_device_ && FAILED(d3d_device_->GetDeviceRemovedReason()));
      const bool async_error = FAILED(last_async_error_hr_);
      if (!device_lost && !async_error &&
          EvaluateHardwareNoErrorStallAction(
              hardware_, hardware_produced_output_, first_hardware_input_at_ms_,
              NowMs(), pending_.size(), ++hardware_stall_polls_,
              kMaxEncoderQueueFrames) != HardwareStallAction::kFallback) {
        // Transient input backpressure with no HRESULT error: drop/skip this
        // frame without disabling D3D11 zero-copy for the healthy pipeline.
        return WEBRTC_VIDEO_CODEC_OK;
      }
      if (used_d3d11_zero_copy && !cached_cpu_i420) {
        cached_cpu_i420 = buffer->ToI420();
      }
      if (!RecoverFromD3D11FailureLocked(
              device_lost, "D3D11-bound MFT stopped granting input",
              /*permanently_disable_d3d11=*/!device_lost)) {
        return WEBRTC_VIDEO_CODEC_ERROR;
      }
      if (!sync_sample_to_pipeline()) {
        return sample_pipeline_mismatch_dropped ? WEBRTC_VIDEO_CODEC_OK
                                                : WEBRTC_VIDEO_CODEC_ERROR;
      }
      if (async_ && !wait_for_async_input(20)) {
        if (FAILED(last_async_error_hr_) && hardware_) {
          if (!FallbackToSoftware(
                  "async input wait failed after D3D11 recovery")) {
            return WEBRTC_VIDEO_CODEC_ERROR;
          }
          if (!sync_sample_to_pipeline()) {
            return sample_pipeline_mismatch_dropped ? WEBRTC_VIDEO_CODEC_OK
                                                    : WEBRTC_VIDEO_CODEC_ERROR;
          }
          if (async_ && !wait_for_async_input(20)) return WEBRTC_VIDEO_CODEC_OK;
        } else {
          return WEBRTC_VIDEO_CODEC_OK;
        }
      }
    } else {
      if (!hardware_ ||
          (!FAILED(last_async_error_hr_) &&
           EvaluateHardwareNoErrorStallAction(
               hardware_, hardware_produced_output_, first_hardware_input_at_ms_,
               NowMs(), pending_.size(), ++hardware_stall_polls_,
               kMaxEncoderQueueFrames) != HardwareStallAction::kFallback)) {
        return WEBRTC_VIDEO_CODEC_OK;
      }
      if (!FallbackToSoftware("stopped granting input"))
        return WEBRTC_VIDEO_CODEC_ERROR;
      if (!sync_sample_to_pipeline()) {
        return sample_pipeline_mismatch_dropped ? WEBRTC_VIDEO_CODEC_OK
                                                : WEBRTC_VIDEO_CODEC_ERROR;
      }
      if (async_ && !wait_for_async_input(20)) return WEBRTC_VIDEO_CODEC_OK;
    }
  }
  if (!sync_sample_to_pipeline()) {
    return sample_pipeline_mismatch_dropped ? WEBRTC_VIDEO_CODEC_OK
                                            : WEBRTC_VIDEO_CODEC_ERROR;
  }
  const auto process_input = [this, &sample]() {
    const int64_t process_start_us = SteadyNowUs();
    const HRESULT result = transform_->ProcessInput(0, sample.Get(), 0);
    performance_.process_input_us += SteadyNowUs() - process_start_us;
    return result;
  };
  if (async_) {
    // An asynchronous MFT grants exactly one ProcessInput call with each
    // METransformNeedInput event.  Never probe ProcessInput opportunistically:
    // doing so is explicitly invalid for hardware encoders.
    --async_input_requests_;
    hr = process_input();
  } else {
    hr = process_input();
    if (hr == MF_E_NOTACCEPTING) {
      DrainOutput();
      hr = process_input();
    }
  }
  if (FAILED(hr) && (used_d3d11_zero_copy || d3d11_zero_copy_active_)) {
    // Fall back from D3D11 zero-copy (including post-GPU CPU/GDI/shield
    // samples or DEVICE_REMOVED) to CPU-mode hardware MFT first, or software
    // fallback if hardware rebind fails, without globally disqualifying HW.
    const bool device_lost =
        IsDeviceRemovedError(hr) ||
        (d3d_device_ && FAILED(d3d_device_->GetDeviceRemovedReason()));
    if (!cached_cpu_i420) {
      cached_cpu_i420 = buffer->ToI420();
    }
    if (!RecoverFromD3D11FailureLocked(
            device_lost, "ProcessInput failed while D3D11 bound",
            /*permanently_disable_d3d11=*/!device_lost)) {
      return WEBRTC_VIDEO_CODEC_ERROR;
    }
    if (!sync_sample_to_pipeline()) {
      return sample_pipeline_mismatch_dropped ? WEBRTC_VIDEO_CODEC_OK
                                              : WEBRTC_VIDEO_CODEC_ERROR;
    }
    if (async_) {
      if (!wait_for_async_input(20)) return WEBRTC_VIDEO_CODEC_OK;
      --async_input_requests_;
    }
    hr = process_input();
  }
  while (FAILED(hr) && hardware_) {
    if (!FallbackToSoftware("ProcessInput failed"))
      return WEBRTC_VIDEO_CODEC_ERROR;
    if (!sync_sample_to_pipeline()) {
      return sample_pipeline_mismatch_dropped ? WEBRTC_VIDEO_CODEC_OK
                                              : WEBRTC_VIDEO_CODEC_ERROR;
    }
    if (async_) {
      if (!wait_for_async_input(20)) return WEBRTC_VIDEO_CODEC_OK;
      --async_input_requests_;
    }
    hr = process_input();
  }
  if (FAILED(hr)) return WEBRTC_VIDEO_CODEC_ERROR;
  if (used_d3d11_zero_copy)
    ++d3d11_zero_copy_frames_;
  else
    ++cpu_fallback_frames_;
  PublishDiagnostics();
  hardware_stall_polls_ = 0;
  if (hardware_) {
    if (first_hardware_input_at_ms_ == 0) {
      first_hardware_input_at_ms_ = std::max<int64_t>(1, NowMs());
    }
    ++hardware_inputs_without_output_;
  }
  last_encoded_timestamp_us_ = frame_timestamp_us;
  pending_.push_back(PendingFrame{frame.rtp_timestamp(), frame.ntp_time_ms(),
                                  sample_time, requested_keyframe});
  force_keyframe_ = false;
  bool pumped = true;
  const int drained = PumpAndDrainAsyncLocked(5, &pumped);
  if (!pumped || drained != WEBRTC_VIDEO_CODEC_OK) {
    if (used_d3d11_zero_copy || d3d11_zero_copy_active_ || hardware_) {
      return RecoverAfterDrainFailureLocked(
                 pumped, /*force_d3d11_recovery=*/used_d3d11_zero_copy,
                 "D3D11 post-input output/async error",
                 "hardware post-input output/async error")
                 ? WEBRTC_VIDEO_CODEC_OK
                 : WEBRTC_VIDEO_CODEC_ERROR;
    }
    return pumped ? drained : WEBRTC_VIDEO_CODEC_ERROR;
  }
  if (hardware_) {
    const int64_t elapsed_us = SteadyNowUs() - encode_start_us;
    consecutive_slow_hardware_frames_ = UpdateHardwareSlowFrameCount(
        elapsed_us, fps_, consecutive_slow_hardware_frames_);
  }
  return WEBRTC_VIDEO_CODEC_OK;
}

MfH264PerformanceDiagnostics MfH264Encoder::GetPerformanceDiagnostics() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return performance_;
}

MfH264RuntimeDiagnostics MfH264Encoder::GetRuntimeDiagnostics() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return diagnostics_;
}

void MfH264Encoder::SetRates(const RateControlParameters& parameters) {
  std::lock_guard<std::mutex> lock(mutex_);
  const int64_t target_bps = parameters.bitrate.get_sum_bps();
  const uint32_t requested_bps = static_cast<uint32_t>(
      std::clamp<int64_t>(target_bps, kMinVideoBitrateBps,
                          kMaxViewerVideoBitrateBps));
  const uint32_t granted_bps = ReserveAggregateBitrate(
      requested_bps, reserved_bitrate_bps_);
  if (granted_bps == 0) return;
  reserved_bitrate_bps_ = granted_bps;
  const QualitySelection next = SelectEffectiveQualityLocked(
      granted_bps, initialized_ && !hardware_);
  // The viewer's cap (and a relayed route's ceiling) bound what is encoded,
  // not just which rung is picked.
  ApplyEffectiveQualitySelectionLocked(next);
}

bool MfH264Encoder::d3d11_zero_copy_active() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return d3d11_zero_copy_active_;
}

bool MfH264Encoder::hardware_disqualified() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return hardware_disqualified_;
}

void MfH264Encoder::SetTestHooksForTest(
    std::shared_ptr<const TestHooks> hooks) {
  std::lock_guard<std::mutex> lock(mutex_);
  test_hooks_ = std::move(hooks);
}

size_t MfH264Encoder::Nv12PoolInUseCountForTest() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return nv12_gpu_pool_ ? nv12_gpu_pool_->ActiveInUseCount() : 0;
}

size_t MfH264Encoder::Nv12PoolCapacityForTest() const {
  return Nv12GpuPool::kMaxSlots;
}

bool MfH264Encoder::IsHardwareEncoderAllowedForProcess() {
  return g_hardware_encoder_allowed.load();
}

webrtc::VideoEncoder::EncoderInfo MfH264Encoder::GetEncoderInfo() const {
  std::lock_guard<std::mutex> lock(mutex_);
  EncoderInfo info;
  info.implementation_name = hardware_ ? "MediaFoundation-H264-Hardware"
                                       : "MediaFoundation-H264-Software";
  info.is_hardware_accelerated = hardware_;
  const bool native_supported = hardware_ && mft_d3d11_aware_ &&
                                !d3d11_zero_copy_disqualified_;
  info.supports_native_handle = native_supported;
  info.has_trusted_rate_controller = false;
  info.requested_resolution_alignment = 2;
  info.apply_alignment_to_all_simulcast_layers = true;
  info.scaling_settings = ScalingSettings(24, 37, 320 * 180);
  if (native_supported) {
    info.preferred_pixel_formats = {webrtc::VideoFrameBuffer::Type::kNative,
                                    webrtc::VideoFrameBuffer::Type::kI420};
  } else {
    info.preferred_pixel_formats = {webrtc::VideoFrameBuffer::Type::kI420};
  }
  return info;
}

bool MfH264Encoder::ActivateTransform(bool hardware) {
  ReleaseTransformLocked(/*drain_output=*/false);
  mft_d3d11_aware_ = false;
  if (test_hooks_ && test_hooks_->activate_transform) {
    ComPtr<IMFTransform> hooked;
    if (!test_hooks_->activate_transform(hardware, &hooked) || !hooked) {
      ReleaseTransformLocked(/*drain_output=*/false);
      hardware_ = false;
      return false;
    }
    transform_ = std::move(hooked);
    hardware_ = hardware;
  } else {
    MFT_REGISTER_TYPE_INFO input{MFMediaType_Video, MFVideoFormat_NV12};
    MFT_REGISTER_TYPE_INFO output{MFMediaType_Video, MFVideoFormat_H264};
    const UINT32 flags = hardware
        ? MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER
        : MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_ASYNCMFT |
              MFT_ENUM_FLAG_LOCALMFT | MFT_ENUM_FLAG_SORTANDFILTER;
    IMFActivate** activations = nullptr;
    UINT32 count = 0;
    if (FAILED(MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, flags, &input, &output,
                         &activations, &count))) {
      return false;
    }
    for (UINT32 index = 0; index < count && !transform_; ++index) {
      ComPtr<IMFTransform> candidate;
      if (SUCCEEDED(activations[index]->ActivateObject(IID_PPV_ARGS(&candidate))))
        transform_ = candidate;
    }
    for (UINT32 index = 0; index < count; ++index) activations[index]->Release();
    CoTaskMemFree(activations);
    hardware_ = hardware && transform_;
    if (!transform_) return false;
  }
  transform_.As(&codec_api_);
  event_generator_.Reset();
  async_ = false;
  async_input_requests_ = 0;
  async_output_events_ = 0;
  async_drain_complete_ = false;
  ComPtr<IMFAttributes> attributes;
  if (SUCCEEDED(transform_->GetAttributes(&attributes)) && attributes) {
    UINT32 is_async = FALSE;
    attributes->GetUINT32(MF_TRANSFORM_ASYNC, &is_async);
    async_ = is_async == TRUE;
    if (async_) {
      if (FAILED(attributes->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE)) ||
          FAILED(transform_.As(&event_generator_)) || !event_generator_) {
        ReleaseTransformLocked(/*drain_output=*/false);
        hardware_ = false;
        return false;
      }
    }
    attributes->SetUINT32(MF_LOW_LATENCY, TRUE);
    if (hardware_) {
      UINT32 d3d11_aware = FALSE;
      attributes->GetUINT32(MF_SA_D3D11_AWARE, &d3d11_aware);
      mft_d3d11_aware_ = (d3d11_aware == TRUE);
    }
  }
  return true;
}

std::optional<uint32_t> MfH264Encoder::ProbeIntelMfxMftMajorVersionLocked()
    const {
  return (test_hooks_ && test_hooks_->probe_intel_mfx_mft_major_version)
             ? test_hooks_->probe_intel_mfx_mft_major_version()
             : ProbeLoadedIntelMfxMftMajorVersion();
}

bool MfH264Encoder::IsLegacyIntelHardwareMftLocked() const {
  return IsLegacyIntelHardwareMft(hardware_,
                                  ProbeIntelMfxMftMajorVersionLocked());
}

bool MfH264Encoder::CanDrainTransformLocked() const {
  return transform_ && !FAILED(last_async_error_hr_) &&
         !FAILED(last_output_error_hr_) &&
         ShouldDrainHardwareMftOnRelease(hardware_,
                                         ProbeIntelMfxMftMajorVersionLocked());
}

bool MfH264Encoder::ShouldCallTransformShutdownLocked() const {
  return ShouldCallHardwareMftShutdown(hardware_,
                                       ProbeIntelMfxMftMajorVersionLocked());
}

void MfH264Encoder::ReleaseTransformLocked(bool drain_output,
                                           size_t async_drain_attempts) {
  ComPtr<IMFTransform> dying = transform_;
  ComPtr<IMFShutdown> shutdown;
  if (transform_) {
    if (drain_output) {
      transform_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
      transform_->ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0);
      if (async_)
        DrainAsyncTransform(async_drain_attempts);
      else
        DrainOutput(/*allow_stream_change_fallback=*/false);
    } else {
      transform_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
    }
    if (transform_.Get() != dying.Get()) {
      // Nested FallbackToSoftware() during DrainOutput() already flushed and
      // shut down `dying`; finish releasing any replacement without draining.
      if (transform_) {
        ReleaseTransformLocked(/*drain_output=*/false);
      }
      return;
    }
    if (transform_)
      transform_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
    if (transform_ && ShouldCallTransformShutdownLocked())
      (void)transform_.As(&shutdown);
  }
  pending_.clear();
  // Release dependent MFT COM views before IMFShutdown::Shutdown(), and never
  // send MFT_MESSAGE_SET_D3D_MANAGER(0) on a dying transform (triggers
  // double-free heap corruption 0xc0000374 on legacy IvyBridge MFT drivers).
  codec_api_.Reset();
  event_generator_.Reset();
  if (shutdown) {
    shutdown->Shutdown();
  }
  shutdown.Reset();
  transform_.Reset();
  dying.Reset();
  async_ = false;
  mft_d3d11_aware_ = false;
  configured_mft_fps_ = 0;
  async_input_requests_ = 0;
  async_output_events_ = 0;
  ResetHardwareStallCountersLocked();
  async_drain_complete_ = false;
  last_async_error_hr_ = S_OK;
  last_output_error_hr_ = S_OK;
  initialized_ = false;
  d3d11_zero_copy_active_ = false;
}

void MfH264Encoder::ReleaseVideoProcessorLocked() {
  if (video_processor_) {
    video_processor_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
    video_processor_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
    ComPtr<IMFShutdown> shutdown;
    if (SUCCEEDED(video_processor_.As(&shutdown)) && shutdown) {
      shutdown->Shutdown();
    }
    video_processor_.Reset();
  }
}

void MfH264Encoder::ResetD3D11PipelineLocked() {
  d3d_vp_.Reset();
  d3d_vp_enum_.Reset();
  d3d_video_context_.Reset();
  d3d_video_device_.Reset();
  if (d3d_context_) d3d_context_->Flush();
  d3d_context_.Reset();
  d3d_device_.Reset();
  dxgi_device_manager_.Reset();
  nv12_gpu_pool_.reset();
  d3d_reset_token_ = 0;
  d3d_vp_src_width_ = 0;
  d3d_vp_src_height_ = 0;
  d3d_vp_dst_width_ = 0;
  d3d_vp_dst_height_ = 0;
  d3d11_zero_copy_active_ = false;
  d3d_vp_stub_active_ = false;
}

bool MfH264Encoder::EnsureVideoProcessorForDeviceLocked(
    ID3D11Device* device,
    ID3D11DeviceContext* context,
    int source_width,
    int source_height) {
  const int dst_width = width_ & ~1;
  const int dst_height = height_ & ~1;
  if (!device || !context || source_width <= 0 || source_height <= 0 ||
      dst_width < 2 || dst_height < 2) {
    return false;
  }
  const bool allow_stub =
      test_hooks_ && test_hooks_->allow_d3d11_video_processor_stub_for_test;
  const bool has_real_vp = d3d_video_device_ && d3d_video_context_ &&
                           d3d_vp_enum_ && d3d_vp_;
  const bool has_stub_vp = d3d_vp_stub_active_ && allow_stub;
  if (d3d_device_.Get() == device && d3d_context_.Get() == context &&
      nv12_gpu_pool_ && d3d_vp_src_width_ == source_width &&
      d3d_vp_src_height_ == source_height && d3d_vp_dst_width_ == dst_width &&
      d3d_vp_dst_height_ == dst_height) {
    if (has_real_vp) {
      return true;
    }
    if (has_stub_vp) {
      if (FAILED(device->GetDeviceRemovedReason()) ||
          !EnsureD3D11MultithreadProtected(context)) {
        return false;
      }
      return true;
    }
  }

  auto try_activate_stub = [&]() -> bool {
    if (!allow_stub) return false;
    if (FAILED(device->GetDeviceRemovedReason()) ||
        !EnsureD3D11MultithreadProtected(context)) {
      return false;
    }
    d3d_vp_.Reset();
    d3d_vp_enum_.Reset();
    d3d_video_context_.Reset();
    d3d_video_device_.Reset();
    d3d_device_ = device;
    d3d_context_ = context;
    d3d_vp_stub_active_ = true;
    if (!nv12_gpu_pool_) nv12_gpu_pool_ = std::make_shared<Nv12GpuPool>();
    d3d_vp_src_width_ = source_width;
    d3d_vp_src_height_ = source_height;
    d3d_vp_dst_width_ = dst_width;
    d3d_vp_dst_height_ = dst_height;
    return true;
  };

  d3d_vp_.Reset();
  d3d_vp_enum_.Reset();
  d3d_vp_stub_active_ = false;
  if (d3d_device_.Get() != device || d3d_context_.Get() != context ||
      !d3d_video_device_ || !d3d_video_context_) {
    if (FAILED(device->GetDeviceRemovedReason()) ||
        !EnsureD3D11MultithreadProtected(context)) {
      return false;
    }
    d3d_video_context_.Reset();
    d3d_video_device_.Reset();
    nv12_gpu_pool_.reset();
    if (FAILED(device->QueryInterface(IID_PPV_ARGS(&d3d_video_device_))) ||
        !d3d_video_device_ ||
        FAILED(context->QueryInterface(IID_PPV_ARGS(&d3d_video_context_))) ||
        !d3d_video_context_) {
      d3d_video_context_.Reset();
      d3d_video_device_.Reset();
      return try_activate_stub();
    }
    d3d_device_ = device;
    d3d_context_ = context;
  } else if (FAILED(device->GetDeviceRemovedReason()) ||
             !EnsureD3D11MultithreadProtected(context)) {
    return false;
  }

  D3D11_VIDEO_PROCESSOR_CONTENT_DESC content_desc{};
  content_desc.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
  content_desc.InputFrameRate = {static_cast<UINT>(std::max(1, fps_)), 1};
  content_desc.InputWidth = static_cast<UINT>(source_width);
  content_desc.InputHeight = static_cast<UINT>(source_height);
  content_desc.OutputFrameRate = {static_cast<UINT>(std::max(1, fps_)), 1};
  content_desc.OutputWidth = static_cast<UINT>(dst_width);
  content_desc.OutputHeight = static_cast<UINT>(dst_height);
  content_desc.Usage = D3D11_VIDEO_USAGE_OPTIMAL_SPEED;
  if (FAILED(d3d_video_device_->CreateVideoProcessorEnumerator(
          &content_desc, &d3d_vp_enum_)) ||
      !d3d_vp_enum_) {
    d3d_vp_enum_.Reset();
    return try_activate_stub();
  }
  UINT input_support = 0;
  UINT output_support = 0;
  if (FAILED(d3d_vp_enum_->CheckVideoProcessorFormat(
          DXGI_FORMAT_B8G8R8A8_UNORM, &input_support)) ||
      !(input_support & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_INPUT) ||
      FAILED(d3d_vp_enum_->CheckVideoProcessorFormat(DXGI_FORMAT_NV12,
                                                     &output_support)) ||
      !(output_support & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT)) {
    d3d_vp_enum_.Reset();
    return try_activate_stub();
  }
  if (FAILED(d3d_video_device_->CreateVideoProcessor(d3d_vp_enum_.Get(), 0,
                                                     &d3d_vp_)) ||
      !d3d_vp_) {
    d3d_vp_.Reset();
    d3d_vp_enum_.Reset();
    return try_activate_stub();
  }

  const RECT src_rect{0, 0, source_width, source_height};
  const RECT dst_rect{0, 0, dst_width, dst_height};
  d3d_video_context_->VideoProcessorSetStreamFrameFormat(
      d3d_vp_.Get(), 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
  d3d_video_context_->VideoProcessorSetStreamSourceRect(d3d_vp_.Get(), 0, TRUE,
                                                        &src_rect);
  d3d_video_context_->VideoProcessorSetStreamDestRect(d3d_vp_.Get(), 0, TRUE,
                                                      &dst_rect);
  d3d_video_context_->VideoProcessorSetOutputTargetRect(d3d_vp_.Get(), TRUE,
                                                        &dst_rect);
  D3D11_VIDEO_PROCESSOR_COLOR_SPACE input_cs{};
  input_cs.Usage = 0;
  input_cs.RGB_Range = 0;
  input_cs.YCbCr_Matrix = 1;
  input_cs.YCbCr_xvYCC = 0;
  input_cs.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_0_255;
  d3d_video_context_->VideoProcessorSetStreamColorSpace(d3d_vp_.Get(), 0,
                                                        &input_cs);
  D3D11_VIDEO_PROCESSOR_COLOR_SPACE output_cs{};
  output_cs.Usage = 0;
  output_cs.RGB_Range = 1;
  output_cs.YCbCr_Matrix = 1;
  output_cs.YCbCr_xvYCC = 0;
  output_cs.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_16_235;
  d3d_video_context_->VideoProcessorSetOutputColorSpace(d3d_vp_.Get(),
                                                        &output_cs);

  if (!nv12_gpu_pool_) nv12_gpu_pool_ = std::make_shared<Nv12GpuPool>();
  d3d_vp_src_width_ = source_width;
  d3d_vp_src_height_ = source_height;
  d3d_vp_dst_width_ = dst_width;
  d3d_vp_dst_height_ = dst_height;
  return true;
}

bool MfH264Encoder::BindD3D11PipelineLocked(ID3D11Device* device,
                                            ID3D11DeviceContext* context,
                                            int source_width,
                                            int source_height,
                                            bool reactivate_transform,
                                            bool* config_stage_reached) {
  if (config_stage_reached) *config_stage_reached = false;
  if ((!reactivate_transform && (!hardware_ || !mft_d3d11_aware_)) ||
      d3d11_zero_copy_disqualified_ || !device || !context) {
    return false;
  }
  if (!EnsureVideoProcessorForDeviceLocked(device, context, source_width,
                                           source_height)) {
    return false;
  }

  // Drain and release any previously bound transform BEFORE resetting or
  // replacing IMFDXGIDeviceManager so active MFT handles are never invalidated
  // mid-flight (https://learn.microsoft.com/en-us/windows/win32/api/mfobjects/nf-mfobjects-imfdxgidevicemanager-resetdevice).
  if (reactivate_transform) {
    ReleaseTransformLocked(/*drain_output=*/CanDrainTransformLocked());
    dxgi_device_manager_.Reset();
    d3d_reset_token_ = 0;
  }
  if (!dxgi_device_manager_) {
    if (FAILED(MFCreateDXGIDeviceManager(&d3d_reset_token_,
                                         &dxgi_device_manager_)) ||
        !dxgi_device_manager_) {
      dxgi_device_manager_.Reset();
      d3d_reset_token_ = 0;
      return false;
    }
    if (FAILED(dxgi_device_manager_->ResetDevice(device, d3d_reset_token_))) {
      dxgi_device_manager_.Reset();
      d3d_reset_token_ = 0;
      return false;
    }
  }

  if (reactivate_transform) {
    if (!ActivateTransform(true) || !mft_d3d11_aware_) {
      ReleaseTransformLocked(/*drain_output=*/false);
      ResetD3D11PipelineLocked();
      return false;
    }
    force_keyframe_ = true;
  }

  // Send MFT_MESSAGE_SET_D3D_MANAGER before setting media types / starting
  // streaming as required by Media Foundation hardware MFT contracts.
  const HRESULT set_mgr_hr = transform_->ProcessMessage(
      MFT_MESSAGE_SET_D3D_MANAGER,
      reinterpret_cast<ULONG_PTR>(dxgi_device_manager_.Get()));
  if (FAILED(set_mgr_hr)) {
    ReleaseTransformLocked(/*drain_output=*/false);
    ResetD3D11PipelineLocked();
    return false;
  }
  if (config_stage_reached) *config_stage_reached = true;
  if (!ConfigureTransform()) {
    ReleaseTransformLocked(/*drain_output=*/false);
    ResetD3D11PipelineLocked();
    return false;
  }
  initialized_ = true;
  d3d11_zero_copy_active_ = true;
  return true;
}

bool MfH264Encoder::RebindHardwareWithoutD3D11Locked() {
  if (!prefer_hardware_ || hardware_disqualified_) return false;
  ReleaseTransformLocked(/*drain_output=*/false);
  if (!video_processor_ && !ConfigureVideoProcessor()) {
    return false;
  }
  if (!ActivateTransform(true) || !ConfigureTransform()) {
    ReleaseTransformLocked(/*drain_output=*/false);
    return false;
  }
  initialized_ = true;
  force_keyframe_ = true;
  return true;
}

bool MfH264Encoder::RecoverFromD3D11FailureLocked(
    bool device_lost,
    const char* reason,
    bool permanently_disable_d3d11) {
  const bool had_hardware = hardware_;
  const int previous_fps = fps_;
  (void)device_lost;
  ReleaseTransformLocked(/*drain_output=*/false);
  ResetD3D11PipelineLocked();
  if (permanently_disable_d3d11) {
    d3d11_zero_copy_disqualified_ = true;
  }
  if (!hardware_ && initialized_ && transform_) {
    return true;
  }
  bool recovered = RebindHardwareWithoutD3D11Locked();
  if (!recovered && had_hardware && !hardware_disqualified_ &&
      previous_fps > 60 && (hardware_max_fps_ == 0 || hardware_max_fps_ > 60)) {
    recovered = StepDownHardwareFpsLocked(reason);
  }
  if (!recovered && !hardware_disqualified_ &&
      ShouldStepDownHardwareResolutionBeforeFallback(
          had_hardware, hardware_resolution_capped_, width_, height_)) {
    recovered = StepDownHardwareResolutionLocked(reason);
  }
  if (!recovered) {
    // Hardware rebind failed after isolating D3D11; switch this encoder cleanly
    // to software MFT without poisoning hardware encoding for other viewers.
    recovered = ActivateSoftwareFallbackLocked(reason, /*blacklist_hardware=*/false);
  }
  force_keyframe_ = true;
  SyncHighResolutionTimerLocked();
  PublishDiagnostics();
  return recovered;
}

bool MfH264Encoder::RecoverAfterDrainFailureLocked(
    bool async_pumped,
    bool force_d3d11_recovery,
    const char* d3d11_reason,
    const char* hw_reason) {
  if (force_d3d11_recovery || d3d11_zero_copy_active_) {
    const HRESULT err_hr =
        !async_pumped ? last_async_error_hr_ : last_output_error_hr_;
    const bool device_lost =
        IsDeviceRemovedError(err_hr) ||
        (d3d_device_ && FAILED(d3d_device_->GetDeviceRemovedReason()));
    return RecoverFromD3D11FailureLocked(
        device_lost, d3d11_reason,
        /*permanently_disable_d3d11=*/!device_lost);
  }
  if (hardware_) {
    return FallbackToSoftware(hw_reason);
  }
  return false;
}

int MfH264Encoder::PumpAndDrainAsyncLocked(size_t attempts, bool* pumped_out) {
  const int64_t output_start_us = SteadyNowUs();
  const bool pumped = !async_ || PumpAsyncEvents(attempts, false);
  const int drained = pumped ? DrainOutput() : WEBRTC_VIDEO_CODEC_ERROR;
  performance_.output_pump_us += SteadyNowUs() - output_start_us;
  if (pumped_out) *pumped_out = pumped;
  return drained;
}

bool MfH264Encoder::EnsureD3D11PipelineForFrameLocked(
    const D3D11TextureBufferInterface& frame) {
  if (!hardware_ || !mft_d3d11_aware_ || d3d11_zero_copy_disqualified_)
    return false;
  ID3D11Device* frame_device = frame.d3d11_device();
  ID3D11DeviceContext* frame_context = frame.d3d11_context();
  ID3D11Texture2D* frame_texture = frame.d3d11_texture();
  if (!frame_device || !frame_context || !frame_texture ||
      frame.texture_width() <= 0 || frame.texture_height() <= 0) {
    return false;
  }
  if (FAILED(frame_device->GetDeviceRemovedReason())) {
    if (d3d11_zero_copy_active_) {
      RecoverFromD3D11FailureLocked(/*device_lost=*/true,
                                    "D3D11 device removed before frame bind",
                                    /*permanently_disable_d3d11=*/false);
    } else {
      ResetD3D11PipelineLocked();
    }
    return false;
  }
  if (!EnsureD3D11MultithreadProtected(frame_context)) {
    if (d3d11_zero_copy_active_) {
      RecoverFromD3D11FailureLocked(
          /*device_lost=*/false,
          "D3D11 immediate context missing multithread protection",
          /*permanently_disable_d3d11=*/false);
    }
    return false;
  }
  if (d3d11_zero_copy_active_ && d3d_device_.Get() == frame_device) {
    if (EnsureVideoProcessorForDeviceLocked(frame_device, frame_context,
                                            frame.texture_width(),
                                            frame.texture_height())) {
      return true;
    }
    const bool device_lost = FAILED(frame_device->GetDeviceRemovedReason());
    RecoverFromD3D11FailureLocked(device_lost,
                                  "hardware MFT failed after VideoProcessor error",
                                  /*permanently_disable_d3d11=*/!device_lost);
    return false;
  }
  if (BindD3D11PipelineLocked(frame_device, frame_context,
                              frame.texture_width(), frame.texture_height(),
                              /*reactivate_transform=*/true)) {
    return true;
  }
  const bool device_lost = FAILED(frame_device->GetDeviceRemovedReason());
  RecoverFromD3D11FailureLocked(device_lost,
                                "hardware MFT failed after D3D11 manager error",
                                /*permanently_disable_d3d11=*/!device_lost);
  return false;
}

bool MfH264Encoder::ConvertD3D11FrameLocked(
    const D3D11TextureBufferInterface& frame,
    int64_t sample_time_100ns,
    int64_t sample_duration_100ns,
    IMFSample** output,
    bool* device_lost) {
  if (device_lost) *device_lost = false;
  const bool stub_active =
      d3d_vp_stub_active_ && test_hooks_ &&
      test_hooks_->allow_d3d11_video_processor_stub_for_test;
  if (!output || !d3d11_zero_copy_active_ || !d3d_device_ || !nv12_gpu_pool_) {
    return false;
  }
  if (!stub_active &&
      (!d3d_video_device_ || !d3d_video_context_ || !d3d_vp_enum_ || !d3d_vp_)) {
    return false;
  }
  *output = nullptr;
  ID3D11Device* frame_device = frame.d3d11_device();
  ID3D11Texture2D* frame_texture = frame.d3d11_texture();
  if (frame_device != d3d_device_.Get() || !frame_texture) return false;
  if (FAILED(frame_device->GetDeviceRemovedReason())) {
    if (device_lost) *device_lost = true;
    return false;
  }

  Nv12GpuPool::AcquiredSlot nv12_slot = nv12_gpu_pool_->Acquire(
      d3d_device_.Get(), d3d_video_device_.Get(), d3d_vp_enum_.Get(), width_,
      height_, stub_active);
  if (!nv12_slot.texture || (!stub_active && !nv12_slot.output_view)) {
    return false;
  }

  // Bind the pool slot lifetime to a single RAII lease immediately so any
  // early return cleanly frees the NV12 slot without double-release.
  ComPtr<IUnknown> lease;
  lease.Attach(new Nv12SampleLease(nv12_gpu_pool_, nv12_slot.slot_index,
                                   nv12_slot.generation));

  HRESULT hr = S_OK;
  if (!stub_active) {
    D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC input_view_desc{};
    input_view_desc.FourCC = 0;
    input_view_desc.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
    input_view_desc.Texture2D.MipSlice = 0;
    input_view_desc.Texture2D.ArraySlice = 0;
    ComPtr<ID3D11VideoProcessorInputView> input_view;
    hr = d3d_video_device_->CreateVideoProcessorInputView(
        frame_texture, d3d_vp_enum_.Get(), &input_view_desc, &input_view);
    if (FAILED(hr) || !input_view) {
      if (IsDeviceRemovedError(hr) ||
          FAILED(frame_device->GetDeviceRemovedReason())) {
        if (device_lost) *device_lost = true;
      }
      return false;
    }

    D3D11_VIDEO_PROCESSOR_STREAM stream{};
    stream.Enable = TRUE;
    stream.pInputSurface = input_view.Get();
    hr = d3d_video_context_->VideoProcessorBlt(
        d3d_vp_.Get(), nv12_slot.output_view.Get(), 0, 1, &stream);
    if (FAILED(hr)) {
      if (IsDeviceRemovedError(hr) ||
          FAILED(frame_device->GetDeviceRemovedReason())) {
        if (device_lost) *device_lost = true;
      }
      return false;
    }
  }

  ComPtr<IMFMediaBuffer> media_buffer;
  hr = MFCreateDXGISurfaceBuffer(__uuidof(ID3D11Texture2D),
                                 nv12_slot.texture.Get(), 0, FALSE,
                                 &media_buffer);
  if (FAILED(hr) || !media_buffer) {
    return false;
  }
  ComPtr<IMF2DBuffer> buffer_2d;
  if (SUCCEEDED(media_buffer.As(&buffer_2d)) && buffer_2d) {
    DWORD contiguous_length = 0;
    if (SUCCEEDED(buffer_2d->GetContiguousLength(&contiguous_length))) {
      media_buffer->SetCurrentLength(contiguous_length);
    }
  }

  ComPtr<IMFSample> sample;
  if (FAILED(MFCreateSample(&sample)) ||
      FAILED(sample->AddBuffer(media_buffer.Get())) ||
      FAILED(sample->SetSampleTime(sample_time_100ns)) ||
      FAILED(sample->SetSampleDuration(sample_duration_100ns))) {
    return false;
  }

  if (test_hooks_ && test_hooks_->attach_lease) {
    if (FAILED(test_hooks_->attach_lease(sample.Get(), media_buffer.Get(),
                                         lease.Get()))) {
      return false;
    }
  } else {
    if (FAILED(sample->SetUnknown(kNv12SampleLeaseGuid, lease.Get()))) {
      return false;
    }
    ComPtr<IMFDXGIBuffer> dxgi_buffer;
    if (SUCCEEDED(media_buffer.As(&dxgi_buffer)) && dxgi_buffer) {
      if (FAILED(dxgi_buffer->SetUnknown(kNv12BufferLeaseGuid, lease.Get()))) {
        sample->SetUnknown(kNv12SampleLeaseGuid, nullptr);
        return false;
      }
    }
  }
  *output = sample.Detach();
  return true;
}

bool MfH264Encoder::ConfigureVideoProcessor() {
  ReleaseVideoProcessorLocked();
  if (FAILED(CoCreateInstance(CLSID_VideoProcessorMFT, nullptr,
                              CLSCTX_INPROC_SERVER,
                              IID_PPV_ARGS(&video_processor_)))) {
    return false;
  }
  ComPtr<IMFAttributes> attributes;
  if (FAILED(video_processor_->GetAttributes(&attributes)) || !attributes ||
      FAILED(attributes->SetUINT32(MF_LOW_LATENCY, TRUE)) ||
      FAILED(attributes->SetUINT32(MF_XVP_DISABLE_FRC, TRUE)) ||
      FAILED(attributes->SetUINT32(MF_XVP_CALLER_ALLOCATES_OUTPUT, TRUE))) {
    ReleaseVideoProcessorLocked();
    return false;
  }
  ComPtr<IMFMediaType> input;
  if (FAILED(MFCreateMediaType(&input)) ||
      FAILED(input->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video)) ||
      FAILED(input->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_I420)) ||
      FAILED(MFSetAttributeSize(input.Get(), MF_MT_FRAME_SIZE, source_width_,
                                source_height_)) ||
      FAILED(MFSetAttributeRatio(input.Get(), MF_MT_FRAME_RATE, fps_, 1)) ||
      FAILED(MFSetAttributeRatio(input.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1)) ||
      FAILED(input->SetUINT32(MF_MT_DEFAULT_STRIDE, source_width_)) ||
      FAILED(input->SetUINT32(MF_MT_INTERLACE_MODE,
                              MFVideoInterlace_Progressive)) ||
      FAILED(video_processor_->SetInputType(0, input.Get(), 0))) {
    ReleaseVideoProcessorLocked();
    return false;
  }
  ComPtr<IMFMediaType> output;
  if (FAILED(MFCreateMediaType(&output)) ||
      FAILED(output->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video)) ||
      FAILED(output->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12)) ||
      FAILED(MFSetAttributeSize(output.Get(), MF_MT_FRAME_SIZE, width_,
                                height_)) ||
      FAILED(MFSetAttributeRatio(output.Get(), MF_MT_FRAME_RATE, fps_, 1)) ||
      FAILED(MFSetAttributeRatio(output.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1)) ||
      FAILED(output->SetUINT32(MF_MT_DEFAULT_STRIDE, width_)) ||
      FAILED(output->SetUINT32(MF_MT_INTERLACE_MODE,
                               MFVideoInterlace_Progressive)) ||
      FAILED(video_processor_->SetOutputType(0, output.Get(), 0)) ||
      FAILED(video_processor_->ProcessMessage(
          MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)) ||
      FAILED(video_processor_->ProcessMessage(
          MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0))) {
    ReleaseVideoProcessorLocked();
    return false;
  }
  return true;
}

bool MfH264Encoder::ConvertFrame(
    const webrtc::I420BufferInterface& frame,
    int64_t sample_time_100ns,
    int64_t sample_duration_100ns,
    IMFSample** output) {
  if (!output) return false;
  *output = nullptr;
  // The capture source already produces system-memory I420. libyuv is pinned
  // by libwebrtc and provides SIMD scaling/interleave without the synchronous
  // XVP output latency seen on legacy Intel drivers. Keep the Media Foundation
  // video processor below as the lazy platform fallback only when libyuv cannot
  // convert the layout, so D3D11-first paths (e.g. single-activation Reconfigure)
  // never allocate an unused XVP yet still encode mixed/readback I420 frames.
  if (ConvertFrameWithLibyuv(frame, sample_time_100ns,
                             sample_duration_100ns, output)) {
    return true;
  }
  if (!video_processor_ && !ConfigureVideoProcessor()) {
    return false;
  }
  const DWORD y_bytes = static_cast<DWORD>(source_width_ * source_height_);
  const DWORD chroma_width = static_cast<DWORD>(source_width_ / 2);
  const DWORD chroma_height = static_cast<DWORD>(source_height_ / 2);
  const DWORD input_bytes = y_bytes + 2 * chroma_width * chroma_height;
  ComPtr<IMFSample> input_sample;
  ComPtr<IMFMediaBuffer> input_buffer;
  if (FAILED(MFCreateSample(&input_sample)) ||
      FAILED(MFCreateMemoryBuffer(input_bytes, &input_buffer)) ||
      FAILED(input_sample->AddBuffer(input_buffer.Get()))) {
    return false;
  }
  BYTE* destination = nullptr;
  DWORD capacity = 0;
  if (FAILED(input_buffer->Lock(&destination, &capacity, nullptr)) ||
      capacity < input_bytes) {
    if (destination) input_buffer->Unlock();
    return false;
  }
  for (int row = 0; row < source_height_; ++row) {
    std::memcpy(destination + static_cast<size_t>(row) * source_width_,
                frame.DataY() + static_cast<size_t>(row) * frame.StrideY(),
                source_width_);
  }
  BYTE* u = destination + y_bytes;
  BYTE* v = u + chroma_width * chroma_height;
  for (DWORD row = 0; row < chroma_height; ++row) {
    std::memcpy(u + static_cast<size_t>(row) * chroma_width,
                frame.DataU() + static_cast<size_t>(row) * frame.StrideU(),
                chroma_width);
    std::memcpy(v + static_cast<size_t>(row) * chroma_width,
                frame.DataV() + static_cast<size_t>(row) * frame.StrideV(),
                chroma_width);
  }
  input_buffer->Unlock();
  if (FAILED(input_buffer->SetCurrentLength(input_bytes)) ||
      FAILED(input_sample->SetSampleTime(sample_time_100ns)) ||
      FAILED(input_sample->SetSampleDuration(sample_duration_100ns)) ||
      FAILED(video_processor_->ProcessInput(0, input_sample.Get(), 0))) {
    return false;
  }

  const DWORD output_bytes = static_cast<DWORD>(width_ * height_ * 3 / 2);
  ComPtr<IMFSample> output_sample;
  ComPtr<IMFMediaBuffer> output_buffer;
  if (FAILED(MFCreateSample(&output_sample)) ||
      FAILED(MFCreateMemoryBuffer(output_bytes, &output_buffer)) ||
      FAILED(output_sample->AddBuffer(output_buffer.Get())) ||
      FAILED(output_sample->SetSampleTime(sample_time_100ns)) ||
      FAILED(output_sample->SetSampleDuration(sample_duration_100ns))) {
    return false;
  }
  MFT_OUTPUT_DATA_BUFFER converted{};
  converted.dwStreamID = 0;
  converted.pSample = output_sample.Get();
  DWORD status = 0;
  const HRESULT result =
      video_processor_->ProcessOutput(0, 1, &converted, &status);
  if (converted.pEvents) converted.pEvents->Release();
  if (FAILED(result)) return false;
  *output = output_sample.Detach();
  return true;
}

bool MfH264Encoder::ConvertFrameWithLibyuv(
    const webrtc::I420BufferInterface& frame,
    int64_t sample_time_100ns,
    int64_t sample_duration_100ns,
    IMFSample** output) {
  if (!output) return false;
  const webrtc::I420BufferInterface* source = &frame;
  if (source_width_ != width_ || source_height_ != height_) {
    if (!scaled_i420_ || scaled_i420_->width() != width_ ||
        scaled_i420_->height() != height_) {
      scaled_i420_ = webrtc::I420Buffer::Create(width_, height_);
    }
    if (!scaled_i420_ ||
        libyuv::I420Scale(
            frame.DataY(), frame.StrideY(), frame.DataU(), frame.StrideU(),
            frame.DataV(), frame.StrideV(), source_width_, source_height_,
            scaled_i420_->MutableDataY(), scaled_i420_->StrideY(),
            scaled_i420_->MutableDataU(), scaled_i420_->StrideU(),
            scaled_i420_->MutableDataV(), scaled_i420_->StrideV(), width_,
            height_, libyuv::kFilterBilinear) != 0) {
      return false;
    }
    source = scaled_i420_.get();
  }

  const DWORD output_bytes = static_cast<DWORD>(width_ * height_ * 3 / 2);
  ComPtr<IMFSample> output_sample;
  ComPtr<IMFMediaBuffer> output_buffer;
  if (FAILED(MFCreateSample(&output_sample)) ||
      FAILED(MFCreateMemoryBuffer(output_bytes, &output_buffer)) ||
      FAILED(output_sample->AddBuffer(output_buffer.Get()))) {
    return false;
  }
  BYTE* destination = nullptr;
  DWORD capacity = 0;
  if (FAILED(output_buffer->Lock(&destination, &capacity, nullptr)) ||
      capacity < output_bytes) {
    if (destination) output_buffer->Unlock();
    return false;
  }
  const int converted = libyuv::I420ToNV12(
      source->DataY(), source->StrideY(), source->DataU(), source->StrideU(),
      source->DataV(), source->StrideV(), destination, width_,
      destination + static_cast<size_t>(width_) * height_, width_, width_,
      height_);
  output_buffer->Unlock();
  if (converted != 0 ||
      FAILED(output_buffer->SetCurrentLength(output_bytes)) ||
      FAILED(output_sample->SetSampleTime(sample_time_100ns)) ||
      FAILED(output_sample->SetSampleDuration(sample_duration_100ns))) {
    return false;
  }
  *output = output_sample.Detach();
  return true;
}

bool MfH264Encoder::ConfigureTransform() {
  if (!hardware_) {
    bitrate_bps_ = std::min(bitrate_bps_, kSoftwareEncoderMaxBitrateBps);
    quality_.bitrate_bps = bitrate_bps_;
  } else if (IsLegacyIntelHardwareMftLocked() &&
             fps_ > kLegacyIntelHardwareMftMaxFps) {
    // Re-check after ActivateTransform(true) loaded the hardware MFT DLL so
    // even the very first transform on legacy Intel (< 7.0) never configures
    // MF_MT_FRAME_RATE above 60 fps.
    fps_ = kLegacyIntelHardwareMftMaxFps;
    quality_.fps = fps_;
  }
  const auto create_output_type = [&](uint32_t target_bitrate_bps,
                                      ComPtr<IMFMediaType>* out_type) -> bool {
    ComPtr<IMFMediaType> output;
    if (FAILED(MFCreateMediaType(&output)) ||
        FAILED(output->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video)) ||
        FAILED(output->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264)) ||
        FAILED(MFSetAttributeSize(output.Get(), MF_MT_FRAME_SIZE, width_,
                                  height_)) ||
        FAILED(MFSetAttributeRatio(output.Get(), MF_MT_FRAME_RATE, fps_, 1)) ||
        FAILED(output->SetUINT32(MF_MT_AVG_BITRATE, target_bitrate_bps)) ||
        FAILED(output->SetUINT32(MF_MT_INTERLACE_MODE,
                                 MFVideoInterlace_Progressive)) ||
        FAILED(output->SetUINT32(MF_MT_MPEG2_PROFILE,
                                 eAVEncH264VProfile_Base))) {
      return false;
    }
    *out_type = std::move(output);
    return true;
  };
  ComPtr<IMFMediaType> output;
  if (!create_output_type(bitrate_bps_, &output)) {
    return false;
  }
  const HRESULT output_hr = transform_->SetOutputType(0, output.Get(), 0);
  if (FAILED(output_hr)) {
    ComPtr<IMFMediaType> safe_output;
    if (!hardware_ || bitrate_bps_ <= kHardwareFallbackSafeBitrateBps ||
        !create_output_type(kHardwareFallbackSafeBitrateBps, &safe_output) ||
        FAILED(transform_->SetOutputType(0, safe_output.Get(), 0))) {
      return false;
    }
    bitrate_bps_ = kHardwareFallbackSafeBitrateBps;
    quality_.bitrate_bps = bitrate_bps_;
  }
  ComPtr<IMFMediaType> input;
  if (FAILED(MFCreateMediaType(&input)) ||
      FAILED(input->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video)) ||
      FAILED(input->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12)) ||
      FAILED(MFSetAttributeSize(input.Get(), MF_MT_FRAME_SIZE, width_,
                                height_)) ||
      FAILED(MFSetAttributeRatio(input.Get(), MF_MT_FRAME_RATE, fps_, 1)) ||
      FAILED(input->SetUINT32(MF_MT_INTERLACE_MODE,
                              MFVideoInterlace_Progressive)) ||
      FAILED(transform_->SetInputType(0, input.Get(), 0))) {
    return false;
  }
  configured_mft_fps_ = fps_;

  VARIANT low_latency = BoolVariant(true);
  SetCodecValue(CODECAPI_AVLowLatencyMode, low_latency);
  SetCodecValue(CODECAPI_AVEncCommonLowLatency, low_latency);
  SetCodecValue(CODECAPI_AVEncCommonRealTime, low_latency);
  VariantClear(&low_latency);
  VARIANT rate_control = UInt32Variant(eAVEncCommonRateControlMode_CBR);
  SetCodecValue(CODECAPI_AVEncCommonRateControlMode, rate_control);
  VariantClear(&rate_control);
  VARIANT bitrate = UInt32Variant(bitrate_bps_);
  SetCodecValue(CODECAPI_AVEncCommonMeanBitRate, bitrate);
  VariantClear(&bitrate);
  VARIANT gop = UInt32Variant(static_cast<uint32_t>(fps_ * 2));
  SetCodecValue(CODECAPI_AVEncMPVGOPSize, gop);
  VariantClear(&gop);
  VARIANT b_frames = UInt32Variant(0);
  SetCodecValue(CODECAPI_AVEncMPVDefaultBPictureCount, b_frames);
  VariantClear(&b_frames);

  if (FAILED(transform_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING,
                                        0)) ||
      FAILED(transform_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM,
                                        0))) {
    return false;
  }
  // Asynchronous transforms advertise their input capacity through events.
  // Waiting here also proves that the selected hardware/software MFT is
  // actually operational before it is exposed to libwebrtc.
  return !async_ || WaitForAsyncInput(500);
}

bool MfH264Encoder::ConfigureEncoderForQualityLocked(
    bool hardware,
    const D3d11RebindTarget* d3d11_target) {
  const int initial_fps = fps_;
  const auto try_activate_and_configure =
      [&](bool* config_stage_reached) -> bool {
    if (d3d11_target != nullptr && hardware) {
      return BindD3D11PipelineLocked(d3d11_target->device,
                                     d3d11_target->context,
                                     d3d11_target->source_width,
                                     d3d11_target->source_height,
                                     /*reactivate_transform=*/true,
                                     config_stage_reached);
    }
    if (config_stage_reached) *config_stage_reached = true;
    return ConfigureVideoProcessor() && ActivateTransform(hardware) &&
           ConfigureTransform();
  };
  const auto cleanup_attempt = [&]() {
    ReleaseTransformLocked(/*drain_output=*/false);
    ReleaseVideoProcessorLocked();
    if (d3d11_target != nullptr) {
      ResetD3D11PipelineLocked();
    }
  };
  if (!hardware) {
    ApplySoftwareResolutionCapLocked();
  }
  const int capped_initial_fps = fps_;
  bool config_stage_reached = false;
  if (try_activate_and_configure(&config_stage_reached)) {
    return true;
  }
  if (d3d11_target != nullptr && !config_stage_reached) {
    cleanup_attempt();
    return false;
  }
  const QualityPreference base_preference =
      EffectiveQualityPreferenceLocked(!hardware);
  const uint32_t target_bps =
      reserved_bitrate_bps_ > 0 ? reserved_bitrate_bps_ : bitrate_bps_;
  static constexpr int kHwFpsSteps[] = {120, 60, 30};
  static constexpr int kSwFpsSteps[] = {30, 15};
  const int* fps_steps = hardware ? kHwFpsSteps : kSwFpsSteps;
  const size_t fps_step_count =
      hardware ? std::size(kHwFpsSteps) : std::size(kSwFpsSteps);
  const bool should_step_fps =
      hardware ? (initial_fps > 60) : (capped_initial_fps > 15);
  if (should_step_fps) {
    // Hardware or inbox software MFTs may not accept >60 fps (or even 60 fps
    // for constrained software setups) on every GPU/driver. Step down cleanly
    // through supported frame-rate caps and latch the working ceiling so
    // SetRates() does not oscillate back into failing rates.
    for (size_t i = 0; i < fps_step_count; ++i) {
      const int cap_fps = fps_steps[i];
      if (cap_fps >= (hardware ? initial_fps : capped_initial_fps)) continue;
      cleanup_attempt();
      QualityPreference stepped = base_preference;
      stepped.max_fps = cap_fps;
      quality_ = SelectQuality(target_bps, source_width_, source_height_, stepped);
      width_ = quality_.width;
      height_ = quality_.height;
      fps_ = quality_.fps;
      bitrate_bps_ = quality_.bitrate_bps;
      if (!hardware) {
        ApplySoftwareResolutionCapLocked();
      }
      config_stage_reached = false;
      if (try_activate_and_configure(&config_stage_reached)) {
        if (hardware) {
          hardware_max_fps_ = cap_fps;
        } else {
          software_max_fps_ = cap_fps;
        }
        return true;
      }
      if (d3d11_target != nullptr && !config_stage_reached) {
        cleanup_attempt();
        return false;
      }
    }
  }
  if (ShouldStepDownHardwareResolutionBeforeFallback(
          hardware, hardware_resolution_capped_, width_, height_)) {
    hardware_resolution_capped_ = true;
    int prev_cap = 0;
    for (const int cap_fps : {std::min(initial_fps, 60), 30}) {
      if (cap_fps == prev_cap) continue;
      prev_cap = cap_fps;
      cleanup_attempt();
      QualityPreference stepped = EffectiveQualityPreferenceLocked(!hardware);
      if (stepped.max_fps <= 0 || stepped.max_fps > cap_fps) {
        stepped.max_fps = cap_fps;
      }
      quality_ =
          SelectQuality(target_bps, source_width_, source_height_, stepped);
      width_ = quality_.width;
      height_ = quality_.height;
      fps_ = quality_.fps;
      bitrate_bps_ = quality_.bitrate_bps;
      config_stage_reached = false;
      if (try_activate_and_configure(&config_stage_reached)) {
        if (cap_fps < initial_fps) {
          hardware_max_fps_ = cap_fps;
        }
        return true;
      }
      if (d3d11_target != nullptr && !config_stage_reached) {
        cleanup_attempt();
        return false;
      }
    }
  }
  cleanup_attempt();
  return false;
}

bool MfH264Encoder::TryAcceptCompatibleOutputType() {
  // A few legacy hardware encoders advertise a concrete H.264 type only after
  // their first input even though encoders are not supposed to renegotiate
  // their output while streaming. Accept one such update only when every
  // browser-visible format property remains compatible with the negotiated
  // stream. A repeated or incompatible change falls back to the Microsoft
  // software MFT instead of risking a loop or an SDP/bitstream mismatch.
  constexpr DWORD kMaxOutputTypes = 32;
  for (DWORD index = 0; index < kMaxOutputTypes; ++index) {
    ComPtr<IMFMediaType> candidate;
    const HRESULT available = transform_->GetOutputAvailableType(
        0, index, candidate.ReleaseAndGetAddressOf());
    if (available == MF_E_NO_MORE_TYPES) break;
    if (FAILED(available) || !candidate) return false;

    GUID major = GUID_NULL;
    GUID subtype = GUID_NULL;
    UINT32 candidate_width = 0;
    UINT32 candidate_height = 0;
    UINT32 frame_rate_numerator = 0;
    UINT32 frame_rate_denominator = 0;
    if (FAILED(candidate->GetGUID(MF_MT_MAJOR_TYPE, &major)) ||
        major != MFMediaType_Video ||
        FAILED(candidate->GetGUID(MF_MT_SUBTYPE, &subtype)) ||
        subtype != MFVideoFormat_H264 ||
        FAILED(MFGetAttributeSize(candidate.Get(), MF_MT_FRAME_SIZE,
                                  &candidate_width, &candidate_height)) ||
        candidate_width != static_cast<UINT32>(width_) ||
        candidate_height != static_cast<UINT32>(height_) ||
        FAILED(MFGetAttributeRatio(candidate.Get(), MF_MT_FRAME_RATE,
                                   &frame_rate_numerator,
                                   &frame_rate_denominator)) ||
        frame_rate_denominator == 0 ||
        static_cast<uint64_t>(frame_rate_numerator) !=
            static_cast<uint64_t>(fps_) * frame_rate_denominator) {
      continue;
    }

    UINT32 interlace = MFVideoInterlace_Progressive;
    if (SUCCEEDED(candidate->GetUINT32(MF_MT_INTERLACE_MODE, &interlace)) &&
        interlace != MFVideoInterlace_Progressive) {
      continue;
    }
    UINT32 profile = eAVEncH264VProfile_Base;
    if (SUCCEEDED(candidate->GetUINT32(MF_MT_MPEG2_PROFILE, &profile)) &&
        profile != eAVEncH264VProfile_Base) {
      continue;
    }
    if (FAILED(candidate->SetUINT32(MF_MT_MPEG2_PROFILE,
                                    eAVEncH264VProfile_Base)) ||
        FAILED(candidate->SetUINT32(MF_MT_AVG_BITRATE, bitrate_bps_)) ||
        FAILED(transform_->SetOutputType(0, candidate.Get(), 0))) {
      continue;
    }
    return true;
  }
  return false;
}

bool MfH264Encoder::Reconfigure() {
  ComPtr<ID3D11Device> preserved_d3d_device = d3d_device_;
  ComPtr<ID3D11DeviceContext> preserved_d3d_context = d3d_context_;
  const bool had_d3d11_pipeline = d3d11_zero_copy_active_;
  const int preserved_src_width =
      d3d_vp_src_width_ > 0 ? d3d_vp_src_width_ : source_width_;
  const int preserved_src_height =
      d3d_vp_src_height_ > 0 ? d3d_vp_src_height_ : source_height_;

  ReleaseTransformLocked(/*drain_output=*/CanDrainTransformLocked(),
                         /*async_drain_attempts=*/100);
  ReleaseVideoProcessorLocked();
  ResetD3D11PipelineLocked();
  scaled_i420_ = nullptr;
  consecutive_slow_hardware_frames_ = 0;
  const bool attempted_hardware =
      ShouldAttemptHardwareEncoder(prefer_hardware_, hardware_disqualified_);
  quality_ = SelectEffectiveQualityLocked(
      reserved_bitrate_bps_ > 0 ? reserved_bitrate_bps_ : bitrate_bps_,
      !attempted_hardware);
  width_ = quality_.width;
  height_ = quality_.height;
  fps_ = quality_.fps;
  bitrate_bps_ = quality_.bitrate_bps;
  const bool can_attempt_d3d11 =
      attempted_hardware && had_d3d11_pipeline && preserved_d3d_device &&
      preserved_d3d_context && !d3d11_zero_copy_disqualified_ &&
      SUCCEEDED(preserved_d3d_device->GetDeviceRemovedReason());
  if (can_attempt_d3d11) {
    D3d11RebindTarget d3d11_target{preserved_d3d_device.Get(),
                                   preserved_d3d_context.Get(),
                                   preserved_src_width,
                                   preserved_src_height};
    initialized_ = ConfigureEncoderForQualityLocked(true, &d3d11_target);
    if (!initialized_) {
      const bool device_lost =
          FAILED(preserved_d3d_device->GetDeviceRemovedReason());
      initialized_ = RecoverFromD3D11FailureLocked(
          device_lost, "hardware MFT failed during D3D11 reconfigure",
          /*permanently_disable_d3d11=*/!device_lost);
    }
  } else {
    initialized_ = attempted_hardware && ConfigureEncoderForQualityLocked(true);
  }
  if (!initialized_) {
    if (attempted_hardware) {
      hardware_disqualified_ = true;
      DisqualifyHardwareEncoderForProcess();
    }
    ReleaseTransformLocked(/*drain_output=*/false);
    ReleaseVideoProcessorLocked();
    ResetD3D11PipelineLocked();
    scaled_i420_ = nullptr;
    quality_ = SelectEffectiveQualityLocked(
        reserved_bitrate_bps_ > 0 ? reserved_bitrate_bps_ : bitrate_bps_, true);
    width_ = quality_.width;
    height_ = quality_.height;
    fps_ = quality_.fps;
    bitrate_bps_ = quality_.bitrate_bps;
    initialized_ = ConfigureEncoderForQualityLocked(false);
  }
  reconfigure_pending_ = false;
  stream_change_reconfigure_pending_ = false;
  force_keyframe_ = true;
  last_encoded_timestamp_us_ = 0;
  SyncHighResolutionTimerLocked();
  PublishDiagnostics();
  return initialized_;
}

bool MfH264Encoder::RestartHardwareWithCurrentCapsLocked() {
  if (!prefer_hardware_ || hardware_disqualified_) return false;
  ReleaseTransformLocked(/*drain_output=*/false);
  ReleaseVideoProcessorLocked();
  ResetD3D11PipelineLocked();
  mft_d3d11_aware_ = false;
  scaled_i420_ = nullptr;
  consecutive_slow_hardware_frames_ = 0;
  stream_change_reconfigure_pending_ = false;
  quality_ = SelectEffectiveQualityLocked(
      reserved_bitrate_bps_ > 0 ? reserved_bitrate_bps_ : bitrate_bps_, false);
  width_ = quality_.width;
  height_ = quality_.height;
  fps_ = quality_.fps;
  bitrate_bps_ = quality_.bitrate_bps;
  initialized_ = ConfigureEncoderForQualityLocked(true);
  if (!initialized_) {
    ReleaseTransformLocked(/*drain_output=*/false);
    ReleaseVideoProcessorLocked();
    ResetD3D11PipelineLocked();
    return false;
  }
  force_keyframe_ = true;
  last_encoded_timestamp_us_ = 0;
  SyncHighResolutionTimerLocked();
  PublishDiagnostics();
  return true;
}

bool MfH264Encoder::StepDownHardwareFpsLocked(const char* reason) {
  hardware_max_fps_ = 60;
  RTC_LOG(LS_WARNING)
      << "Media Foundation hardware H.264 encoder "
      << (reason ? reason : "failed above 60 fps")
      << "; stepping hardware encoder down to <= 60 fps before fallback";
  return RestartHardwareWithCurrentCapsLocked();
}

bool MfH264Encoder::StepDownHardwareResolutionLocked(const char* reason) {
  hardware_resolution_capped_ = true;
  RTC_LOG(LS_WARNING)
      << "Media Foundation hardware H.264 encoder "
      << (reason ? reason : "failed above 1080p")
      << "; stepping hardware encoder down to <= 1080p before software fallback";
  return RestartHardwareWithCurrentCapsLocked();
}

bool MfH264Encoder::ActivateSoftwareFallbackLocked(const char* reason,
                                                   bool blacklist_hardware) {
  if (transform_ && initialized_ && !hardware_) return true;
  if (blacklist_hardware) {
    hardware_disqualified_ = true;
    DisqualifyHardwareEncoderForProcess();
  }
  RTC_LOG(LS_WARNING)
      << "Media Foundation hardware H.264 encoder "
      << (reason ? reason : "became unusable")
      << "; using the approved software MFT fallback";
  ReleaseTransformLocked(/*drain_output=*/false);
  ReleaseVideoProcessorLocked();
  ResetD3D11PipelineLocked();
  mft_d3d11_aware_ = false;
  hardware_ = false;
  scaled_i420_ = nullptr;
  consecutive_slow_hardware_frames_ = 0;
  stream_change_reconfigure_pending_ = false;
  quality_ = SelectEffectiveQualityLocked(
      reserved_bitrate_bps_ > 0 ? reserved_bitrate_bps_ : bitrate_bps_, true);
  width_ = quality_.width;
  height_ = quality_.height;
  fps_ = quality_.fps;
  bitrate_bps_ = quality_.bitrate_bps;
  ApplySoftwareResolutionCapLocked();
  initialized_ = ConfigureEncoderForQualityLocked(false);
  if (!initialized_) {
    ReleaseTransformLocked(/*drain_output=*/false);
    ReleaseVideoProcessorLocked();
  }
  force_keyframe_ = true;
  last_encoded_timestamp_us_ = 0;
  SyncHighResolutionTimerLocked();
  PublishDiagnostics();
  return initialized_;
}

bool MfH264Encoder::FallbackToSoftware(const char* reason) {
  if (!hardware_ && initialized_ && transform_) return true;
  if (hardware_ && fps_ > 60 &&
      (hardware_max_fps_ == 0 || hardware_max_fps_ > 60) &&
      StepDownHardwareFpsLocked(reason)) {
    return true;
  }
  if (ShouldStepDownHardwareResolutionBeforeFallback(
          hardware_, hardware_resolution_capped_, width_, height_) &&
      StepDownHardwareResolutionLocked(reason)) {
    return true;
  }
  hardware_disqualified_ = true;
  DisqualifyHardwareEncoderForProcess();
  return ActivateSoftwareFallbackLocked(reason, /*blacklist_hardware=*/true);
}

bool MfH264Encoder::SetCodecValue(const GUID& key, VARIANT value) {
  return codec_api_ && SUCCEEDED(codec_api_->SetValue(&key, &value));
}

bool MfH264Encoder::PumpAsyncEvents(
    size_t attempts,
    bool wait_for_input,
    std::optional<std::chrono::steady_clock::time_point> deadline,
    bool stop_on_drain_complete) {
  if (!async_ || !event_generator_) return !async_;
  last_async_error_hr_ = S_OK;
  if (wait_for_input) last_output_error_hr_ = S_OK;
  const size_t polls = std::max<size_t>(attempts, 1);
  for (size_t attempt = 0; attempt < polls; ++attempt) {
    bool received_event = false;
    for (;;) {
      if (deadline.has_value() &&
          std::chrono::steady_clock::now() >= *deadline) {
        break;
      }
      ComPtr<IMFMediaEvent> event;
      const HRESULT hr =
          event_generator_->GetEvent(MF_EVENT_FLAG_NO_WAIT, &event);
      if (SUCCEEDED(hr)) {
        received_event = true;
        HRESULT status = S_OK;
        if (FAILED(event->GetStatus(&status)) || FAILED(status)) {
          last_async_error_hr_ = FAILED(status) ? status : E_FAIL;
          return false;
        }
        MediaEventType type = MEUnknown;
        if (FAILED(event->GetType(&type))) {
          last_async_error_hr_ = E_FAIL;
          return false;
        }
        if (type == METransformNeedInput)
          ++async_input_requests_;
        else if (type == METransformHaveOutput)
          ++async_output_events_;
        else if (type == METransformDrainComplete) {
          async_drain_complete_ = true;
          if (stop_on_drain_complete) break;
        }
        if (type == MEError) {
          last_async_error_hr_ = FAILED(status) ? status : E_FAIL;
          return false;
        }
      } else if (hr != MF_E_NO_EVENTS_AVAILABLE) {
        last_async_error_hr_ = hr;
        return false;
      } else {
        break;
      }
    }
    // Some transforms do not issue their next input request until the prior
    // output grant has been consumed.  Consume only the output events already
    // observed; DrainOutput itself never polls or invents an async grant.
    if (wait_for_input && async_output_events_ > 0 &&
        DrainOutput() != WEBRTC_VIDEO_CODEC_OK) {
      last_async_error_hr_ =
          FAILED(last_output_error_hr_) ? last_output_error_hr_ : E_FAIL;
      return false;
    }
    if (wait_for_input && (!async_ || async_input_requests_ > 0)) return true;
    if (stop_on_drain_complete && async_drain_complete_) return true;
    if (deadline.has_value() &&
        std::chrono::steady_clock::now() >= *deadline) {
      break;
    }
    if (!wait_for_input && received_event) continue;
    if (attempt + 1 == polls) break;
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
  }
  return true;
}

bool MfH264Encoder::WaitForAsyncInput(size_t attempts) {
  if (!async_ || async_input_requests_ > 0) return true;
  if (!PumpAsyncEvents(attempts, true)) return false;
  return !async_ || async_input_requests_ > 0;
}

int MfH264Encoder::DrainAsyncTransform(size_t attempts) {
  async_drain_complete_ = false;
  const auto deadline =
      std::chrono::steady_clock::now() + std::chrono::milliseconds(attempts);
  for (;;) {
    if (!PumpAsyncEvents(/*attempts=*/1, /*wait_for_input=*/false, deadline,
                         /*stop_on_drain_complete=*/true)) {
      return WEBRTC_VIDEO_CODEC_ERROR;
    }
    const int drained = DrainOutput(/*allow_stream_change_fallback=*/false);
    if (drained != WEBRTC_VIDEO_CODEC_OK) return drained;
    if (async_drain_complete_) return WEBRTC_VIDEO_CODEC_OK;
    if (std::chrono::steady_clock::now() >= deadline) {
      return WEBRTC_VIDEO_CODEC_ERROR;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
  }
}

int MfH264Encoder::DrainOutput(bool allow_stream_change_fallback) {
  last_output_error_hr_ = S_OK;
  MFT_OUTPUT_STREAM_INFO info{};
  const HRESULT stream_info_hr = transform_->GetOutputStreamInfo(0, &info);
  if (FAILED(stream_info_hr)) {
    last_output_error_hr_ = stream_info_hr;
    return WEBRTC_VIDEO_CODEC_ERROR;
  }
  for (size_t count = 0; count < 4; ++count) {
    // An asynchronous MFT grants exactly one ProcessOutput call with each
    // METransformHaveOutput event.  Synchronous transforms keep the ordinary
    // pull-until-NEED_MORE_INPUT behavior.
    if (async_ && async_output_events_ == 0) return WEBRTC_VIDEO_CODEC_OK;
    if (async_) --async_output_events_;
    ComPtr<IMFSample> allocated_sample;
    ComPtr<IMFMediaBuffer> allocated_buffer;
    MFT_OUTPUT_DATA_BUFFER output{};
    output.dwStreamID = 0;
    if (!(info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES)) {
      DWORD capacity = std::max<DWORD>(info.cbSize, 2 * 1024 * 1024);
      if (FAILED(MFCreateSample(&allocated_sample)) ||
          FAILED(MFCreateMemoryBuffer(capacity, &allocated_buffer)) ||
          FAILED(allocated_sample->AddBuffer(allocated_buffer.Get()))) {
        return WEBRTC_VIDEO_CODEC_MEMORY;
      }
      output.pSample = allocated_sample.Get();
    }
    DWORD status = 0;
    const HRESULT hr = transform_->ProcessOutput(0, 1, &output, &status);
    if (output.pEvents) output.pEvents->Release();
    ComPtr<IMFSample> provided_sample;
    if ((info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES) && output.pSample)
      provided_sample.Attach(output.pSample);
    if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) return WEBRTC_VIDEO_CODEC_OK;
    if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
      if (!allow_stream_change_fallback) {
        // Never invoke TryAcceptCompatibleOutputType or nested
        // FallbackToSoftware / ResetD3D11PipelineLocked while ReleaseTransformLocked
        // still owns `dying` on the call stack; unwind DrainOutput first so the
        // outer teardown finishes Shutdown() and drops all MFT COM refs cleanly.
        return WEBRTC_VIDEO_CODEC_ERROR;
      }
      if (hardware_ && hardware_output_stream_changes_++ == 0 &&
          TryAcceptCompatibleOutputType()) {
        RTC_LOG(LS_WARNING)
            << "Media Foundation hardware H.264 encoder advertised one "
               "late compatible output type; continuing with hardware";
        return WEBRTC_VIDEO_CODEC_OK;
      }
      // The negotiated H.264 stream is fixed for this encoder instance. A
      // repeated or incompatible hardware change can otherwise recreate the
      // same legacy MFT forever without producing a frame. Fail over to the
      // approved software MFT; a software transform keeps the bounded
      // controlled-recreation path.
      if (hardware_)
        return FallbackToSoftware("changed to an incompatible output stream")
                   ? WEBRTC_VIDEO_CODEC_OK
                   : WEBRTC_VIDEO_CODEC_ERROR;
      reconfigure_pending_ = true;
      stream_change_reconfigure_pending_ = true;
      return WEBRTC_VIDEO_CODEC_OK;
    }
    if (FAILED(hr) || !output.pSample) {
      last_output_error_hr_ = FAILED(hr) ? hr : E_FAIL;
      return WEBRTC_VIDEO_CODEC_ERROR;
    }
    const int delivered = DeliverSample(output.pSample);
    if (delivered != WEBRTC_VIDEO_CODEC_OK) return delivered;
  }
  return WEBRTC_VIDEO_CODEC_OK;
}

int MfH264Encoder::DeliverSample(IMFSample* sample) {
  if (pending_.empty()) return WEBRTC_VIDEO_CODEC_ERROR;
  ComPtr<IMFMediaBuffer> contiguous;
  if (FAILED(sample->ConvertToContiguousBuffer(&contiguous)))
    return WEBRTC_VIDEO_CODEC_ERROR;
  BYTE* bytes = nullptr;
  DWORD length = 0;
  if (FAILED(contiguous->Lock(&bytes, nullptr, &length)))
    return WEBRTC_VIDEO_CODEC_ERROR;
  // MFVideoFormat_H264 is required to produce Annex-B access units, which is
  // the representation libwebrtc's H.264 packetizer consumes. Fail closed on
  // a non-conforming transform instead of inventing an application packetizer.
  if (!HasAnnexBStartCode(bytes, length)) {
    contiguous->Unlock();
    return WEBRTC_VIDEO_CODEC_ERROR;
  }
  const PendingFrame frame = pending_.front();
  pending_.pop_front();
  hardware_stall_polls_ = 0;
  if (hardware_) {
    hardware_produced_output_ = true;
    if (hardware_inputs_without_output_ > 0) {
      --hardware_inputs_without_output_;
    }
    first_hardware_input_at_ms_ =
        hardware_inputs_without_output_ > 0
            ? std::max<int64_t>(1, NowMs())
            : 0;
  }
  auto encoded_data = webrtc::EncodedImageBuffer::Create(bytes, length);
  const bool idr = HasIdr(bytes, length);
  if (frame.requested_keyframe && !idr) force_keyframe_ = true;
  contiguous->Unlock();

  webrtc::EncodedImage image;
  image.SetEncodedData(encoded_data);
  image._encodedWidth = width_;
  image._encodedHeight = height_;
  image.SetRtpTimestamp(frame.rtp_timestamp);
  image.ntp_time_ms_ = frame.capture_time_ms;
  image.capture_time_ms_ = frame.capture_time_ms;
  image.set_frame_type(idr ? webrtc::VideoFrameType::kVideoFrameKey
                           : webrtc::VideoFrameType::kVideoFrameDelta);
  image.content_type_ = webrtc::VideoContentType::SCREENSHARE;

  webrtc::CodecSpecificInfo codec;
  codec.codecType = webrtc::kVideoCodecH264;
  codec.codecSpecific.H264.packetization_mode =
      webrtc::H264PacketizationMode::NonInterleaved;
  codec.codecSpecific.H264.temporal_idx = webrtc::kNoTemporalIdx;
  codec.codecSpecific.H264.idr_frame = idr;
  codec.codecSpecific.H264.base_layer_sync = false;
  callback_->OnEncodedImage(image, &codec);
  return WEBRTC_VIDEO_CODEC_OK;
}

void MfH264Encoder::RequestKeyFrame() {
  VARIANT request = BoolVariant(true);
  SetCodecValue(CODECAPI_AVEncVideoForceKeyFrame, request);
  VariantClear(&request);
}

void MfH264Encoder::SyncHighResolutionTimerLocked() {
  if (initialized_) {
    if (!high_res_timer_.has_value()) {
      high_res_timer_.emplace(1);
    }
  } else {
    high_res_timer_.reset();
  }
}

bool MfH264Encoder::HighResolutionTimerActiveForTest() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return high_res_timer_.has_value();
}

void MfH264Encoder::PublishDiagnostics() const {
  const bool legacy_intel_in_place =
      initialized_ && hardware_ && IsLegacyIntelHardwareMftLocked();
  int effective_max_fps = 0;
  if (initialized_ && !hardware_) {
    effective_max_fps =
        software_max_fps_ > 0
            ? std::min(software_max_fps_, kSoftwareEncoderMaxFps)
            : kSoftwareEncoderMaxFps;
  } else if (legacy_intel_in_place) {
    effective_max_fps =
        hardware_max_fps_ > 0
            ? std::min(hardware_max_fps_, kLegacyIntelHardwareMftMaxFps)
            : kLegacyIntelHardwareMftMaxFps;
  } else if (hardware_max_fps_ > 0) {
    effective_max_fps = hardware_max_fps_;
  }
  const QualityPreference raw_pref = NormalizeQualityPreference(
      session_id_.empty() ? g_quality_preference.load() : preference_);
  const QualityPreference effective_pref = NormalizeQualityPreference(
      EffectiveQualityPreferenceLocked(initialized_ && !hardware_));
  bool has_cap_pair = false;
  bool has_probed_pair = false;
  QualitySelection uncapped{};
  QualitySelection probed_uncapped{};
  QualitySelection capped{};
  if (initialized_ && !reconfigure_pending_ && source_width_ > 0 &&
      source_height_ > 0) {
    const uint32_t target_bps =
        reserved_bitrate_bps_ > 0 ? reserved_bitrate_bps_ : bitrate_bps_;
    uncapped = SelectQuality(target_bps, source_width_, source_height_, raw_pref);
    capped = SelectEffectiveQualityLocked(target_bps, !hardware_);
    has_cap_pair =
        std::string_view(uncapped.id) != std::string_view(capped.id) ||
        uncapped.width != capped.width ||
        uncapped.height != capped.height || uncapped.fps != capped.fps ||
        uncapped.bitrate_bps != capped.bitrate_bps;
    // Mirror TransportSessionCore::ApplyQualityTarget preference-floor probing
    // (on direct peers or relays without an explicit operator cap) so combined
    // probing + encoder capping (e.g. reserved=30M, SW cap=25M, floor=50M)
    // validates against the exact expected capped encoder rung.
    if (raw_pref.enforce_bitrate_floor &&
        raw_pref.minimum_bitrate_bps > target_bps) {
      probed_uncapped = SelectQuality(raw_pref.minimum_bitrate_bps,
                                      source_width_, source_height_, raw_pref);
      has_probed_pair =
          std::string_view(probed_uncapped.id) != std::string_view(capped.id) ||
          probed_uncapped.width != capped.width ||
          probed_uncapped.height != capped.height ||
          probed_uncapped.fps != capped.fps ||
          probed_uncapped.bitrate_bps != capped.bitrate_bps;
    }
  }
  const bool has_expected_capped = has_cap_pair || has_probed_pair;
  diagnostics_ = {
      initialized_,
      hardware_,
      quality_.id,
      width_,
      height_,
      fps_,
      bitrate_bps_,
      d3d11_zero_copy_active_,
      d3d11_zero_copy_frames_,
      cpu_fallback_frames_,
      software_fallback_state_,
      software_fallback_seq_,
      reconfigure_pending_,
      legacy_intel_in_place,
      effective_max_fps,
      hardware_resolution_capped_,
      reserved_bitrate_bps_,
      effective_pref.minimum_bitrate_bps,
      effective_pref.enforce_bitrate_floor,
      has_cap_pair,
      has_cap_pair ? uncapped.id : std::string(),
      has_cap_pair ? uncapped.width : 0,
      has_cap_pair ? uncapped.height : 0,
      has_cap_pair ? uncapped.fps : 0,
      has_cap_pair ? uncapped.bitrate_bps : 0u,
      has_probed_pair,
      has_probed_pair ? probed_uncapped.id : std::string(),
      has_probed_pair ? probed_uncapped.width : 0,
      has_probed_pair ? probed_uncapped.height : 0,
      has_probed_pair ? probed_uncapped.fps : 0,
      has_probed_pair ? probed_uncapped.bitrate_bps : 0u,
      has_expected_capped,
      has_expected_capped ? capped.id : std::string(),
      has_expected_capped ? capped.width : 0,
      has_expected_capped ? capped.height : 0,
      has_expected_capped ? capped.fps : 0,
      has_expected_capped ? capped.bitrate_bps : 0u,
  };
  std::lock_guard lock(g_diagnostics_mutex);
  g_diagnostics = diagnostics_;
}

std::vector<webrtc::SdpVideoFormat>
MfH264EncoderFactory::GetSupportedFormats() const {
  return {webrtc::SdpVideoFormat(
      "H264", {{"level-asymmetry-allowed", "1"},
                {"packetization-mode", "1"},
                {"profile-level-id", "42e01f"}},
      {webrtc::ScalabilityMode::kL1T1})};
}

MfH264EncoderFactory::MfH264EncoderFactory(std::string session_id)
    : session_id_(std::move(session_id)) {}

webrtc::VideoEncoderFactory::CodecSupport
MfH264EncoderFactory::QueryCodecSupport(
    const webrtc::SdpVideoFormat& format,
    std::optional<std::string> scalability_mode,
    std::optional<webrtc::Resolution> resolution) const {
  const bool size_ok = !resolution ||
                       (resolution->width <= 4096 && resolution->height <= 4096);
  const bool mode_ok = !scalability_mode || *scalability_mode == "L1T1";
  return {.is_supported = IsH264(format) && mode_ok && size_ok,
          .is_power_efficient = false};
}

std::unique_ptr<webrtc::VideoEncoder> MfH264EncoderFactory::Create(
    const webrtc::Environment&,
    const webrtc::SdpVideoFormat& format) {
  return IsH264(format)
             ? std::make_unique<MfH264Encoder>(
                   HardwareEncoderAllowedByEnvironment(), session_id_)
             : nullptr;
}

}  // namespace imcodes::rd
