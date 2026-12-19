#ifndef IMCODES_REMOTE_DESKTOP_MF_H264_ENCODER_H_
#define IMCODES_REMOTE_DESKTOP_MF_H264_ENCODER_H_

#include <windows.h>
#include <codecapi.h>
#include <d3d11.h>
#include <d3d11_4.h>
#include <icodecapi.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mftransform.h>

#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstddef>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include <wrl/client.h>

#include "api/environment/environment.h"
#include "api/video/i420_buffer.h"
#include "api/video_codecs/scalability_mode.h"
#include "api/video_codecs/sdp_video_format.h"
#include "api/video_codecs/video_encoder.h"
#include "api/video_codecs/video_encoder_factory.h"
#include "third_party/imcodes_remote_desktop/common/encode_speed_governor.h"
#include "third_party/imcodes_remote_desktop/common/protocol_contracts.h"
#include "third_party/imcodes_remote_desktop/d3d11_frame_buffer.h"
#include "third_party/imcodes_remote_desktop/quality_ladder.h"
#include "third_party/imcodes_remote_desktop/worker_policy.h"

namespace imcodes::rd {

class Nv12GpuPool;

enum class SoftwareFallbackState {
  kNone = 0,
  kPending = 1,
  kSucceeded = 2,
  kFailed = 3,
};

struct MfH264SoftwareFallbackStatus {
  SoftwareFallbackState state = SoftwareFallbackState::kNone;
  uint64_t seq = 0;
  bool initialized = false;
  bool hardware = false;
};

struct MfH264RuntimeDiagnostics {
  bool initialized = false;
  bool hardware = false;
  std::string preset = "1080p30";
  int width = 1920;
  int height = 1080;
  int fps = 30;
  uint32_t bitrate_bps = kInitialVideoBitrateBps;
  bool d3d11_zero_copy_active = false;
  uint64_t d3d11_zero_copy_frames = 0;
  uint64_t cpu_fallback_frames = 0;
  SoftwareFallbackState software_fallback_state = SoftwareFallbackState::kNone;
  uint64_t software_fallback_seq = 0;
  bool reconfigure_pending = false;
  bool legacy_intel_in_place = false;
  int effective_max_fps = 0;
  bool hardware_resolution_capped = false;
  uint32_t reserved_bitrate_bps = 0;
  uint32_t preference_minimum_bitrate_bps = 0;
  bool preference_enforce_bitrate_floor = false;
  bool has_uncapped_selection = false;
  std::string uncapped_preset;
  int uncapped_width = 0;
  int uncapped_height = 0;
  int uncapped_fps = 0;
  uint32_t uncapped_bitrate_bps = 0;
  bool has_probed_uncapped_selection = false;
  std::string probed_uncapped_preset;
  int probed_uncapped_width = 0;
  int probed_uncapped_height = 0;
  int probed_uncapped_fps = 0;
  uint32_t probed_uncapped_bitrate_bps = 0;
  bool has_expected_capped_selection = false;
  std::string expected_capped_preset;
  int expected_capped_width = 0;
  int expected_capped_height = 0;
  int expected_capped_fps = 0;
  uint32_t expected_capped_bitrate_bps = 0;
};

struct MfH264PerformanceDiagnostics {
  uint64_t encode_calls = 0;
  uint64_t conversion_us = 0;
  uint64_t input_wait_us = 0;
  uint64_t process_input_us = 0;
  uint64_t output_pump_us = 0;
};

MfH264RuntimeDiagnostics GetMfH264RuntimeDiagnostics();
// Number of initialized Media Foundation encoders currently owned by the
// worker.  A single encoder may consume the legacy preference/diagnostics
// snapshot; once peers share a worker each transport's SetRates target is the
// only safe quality authority.
std::size_t GetMfH264ActiveEncoderCount();
std::optional<MfH264RuntimeDiagnostics>
GetMfH264RuntimeDiagnosticsForSession(std::string_view session_id);
struct MfH264QualityDecision {
  bool accepted = false;
  bool deferred = false;
  bool has_encoder_bitrate = false;
  uint32_t encoder_bitrate_bps = 0;
};
// Pure quality decision seam used by PeerSession and native regression tests.
// A missing session-bound encoder is a normal lazy-libwebrtc window and must
// never borrow another peer's diagnostics.
MfH264QualityDecision EvaluateMfH264QualityDecision(
    const std::optional<MfH264RuntimeDiagnostics>& own,
    const imcodes::remote_desktop::common::QualitySelection& selection,
    std::size_t active_encoder_count,
    bool closed) noexcept;
void SetMfH264QualityPreferenceForSession(
    std::string_view session_id,
    const QualityPreference& preference) noexcept;
void DisqualifyHardwareEncoderForProcess();
bool RequestSoftwareFallbackForSession(std::string_view session_id);
std::optional<MfH264SoftwareFallbackStatus>
GetMfH264SoftwareFallbackStatusForSession(std::string_view session_id);
void ClearMfH264SoftwareFallbackStatusForSession(std::string_view session_id);
// Legacy encoder preference (relay cap already folded in), published by a
// session's quality ladder. It is consumed for single-viewer compatibility;
// with multiple active encoders each transport's SetRates target is the
// authoritative per-viewer quality input.
void SetMfH264QualityPreference(const QualityPreference& preference) noexcept;

// Media Foundation H.264 encoder integrated behind libwebrtc's encoder API.
// libwebrtc remains authoritative for RTP/RTCP, PLI, NACK, pacing,
// retransmission and congestion feedback; SetRates is the only network-driven
// input translated to the platform encoder.
class MfH264Encoder final : public webrtc::VideoEncoder {
 public:
  explicit MfH264Encoder(bool prefer_hardware = true,
                         std::string session_id = {});
  ~MfH264Encoder() override;

  int InitEncode(const webrtc::VideoCodec* codec_settings,
                 const Settings& settings) override;
  int32_t RegisterEncodeCompleteCallback(
      webrtc::EncodedImageCallback* callback) override;
  int32_t Release() override;
  int32_t Encode(
      const webrtc::VideoFrame& frame,
      const std::vector<webrtc::VideoFrameType>* frame_types) override;
  MfH264PerformanceDiagnostics GetPerformanceDiagnostics() const;
  void SetRates(const RateControlParameters& parameters) override;
  EncoderInfo GetEncoderInfo() const override;
  // Re-select under a changed preference without waiting for SetRates.
  void ApplyQualityPreference(const QualityPreference& preference);
  bool RequestSoftwareFallbackIfHardware();
  const std::string& session_id() const { return session_id_; }
  // Per-instance diagnostics used by the peer's quality adapter and native
  // multi-peer tests. The legacy free getter is only a single-viewer
  // compatibility snapshot.
  MfH264RuntimeDiagnostics GetRuntimeDiagnostics() const;

  // For test verification against mocked/custom D3D11/MF setups: returns
  // whether D3D11 zero-copy can be attempted on the currently bound MFT.
  bool d3d11_zero_copy_active() const;
  bool hardware_disqualified() const;

  struct TestHooks {
    std::function<bool(bool hardware,
                       Microsoft::WRL::ComPtr<IMFTransform>* out)>
        activate_transform;
    std::function<HRESULT(IMFSample* sample,
                          IMFMediaBuffer* buffer,
                          IUnknown* lease)>
        attach_lease;
    // Test-only opt-in for headless WARP environments without D3D11
    // VideoProcessor NV12 support. Production and unhooked tests stay false.
    bool allow_d3d11_video_processor_stub_for_test = false;
    std::function<int64_t()> now_ms;
    std::function<std::optional<uint32_t>()> probe_intel_mfx_mft_major_version;
  };
  void SetTestHooksForTest(std::shared_ptr<const TestHooks> hooks);
  size_t Nv12PoolInUseCountForTest() const;
  size_t Nv12PoolCapacityForTest() const;
  bool HighResolutionTimerActiveForTest() const;
  static bool IsHardwareEncoderAllowedForProcess();

 private:
  struct PendingFrame {
    uint32_t rtp_timestamp;
    int64_t capture_time_ms;
    int64_t sample_time_100ns;
    bool requested_keyframe;
  };
  struct D3d11RebindTarget {
    ID3D11Device* device = nullptr;
    ID3D11DeviceContext* context = nullptr;
    int source_width = 0;
    int source_height = 0;
  };

  bool ActivateTransform(bool hardware);
  bool ConfigureVideoProcessor();
  std::optional<uint32_t> ProbeIntelMfxMftMajorVersionLocked() const;
  bool IsLegacyIntelHardwareMftLocked() const;
  bool CanDrainTransformLocked() const;
  bool ShouldCallTransformShutdownLocked() const;
  void ApplyEffectiveQualitySelectionLocked(const QualitySelection& next);
  void ReleaseTransformLocked(bool drain_output,
                              size_t async_drain_attempts = 500);
  void ReleaseVideoProcessorLocked();
  void ResetD3D11PipelineLocked();
  bool EnsureVideoProcessorForDeviceLocked(ID3D11Device* device,
                                           ID3D11DeviceContext* context,
                                           int source_width,
                                           int source_height);
  bool BindD3D11PipelineLocked(ID3D11Device* device,
                               ID3D11DeviceContext* context,
                               int source_width,
                               int source_height,
                               bool reactivate_transform,
                               bool* config_stage_reached = nullptr);
  bool EnsureD3D11PipelineForFrameLocked(const D3D11TextureBufferInterface& frame);
  bool RebindHardwareWithoutD3D11Locked();
  bool ActivateSoftwareFallbackLocked(const char* reason,
                                      bool blacklist_hardware);
  bool RestartHardwareWithCurrentCapsLocked();
  bool StepDownHardwareFpsLocked(const char* reason);
  bool StepDownHardwareResolutionLocked(const char* reason);
  QualityPreference EffectiveQualityPreferenceLocked(bool software_limits) const;
  QualitySelection SelectEffectiveQualityLocked(uint32_t target_bps,
                                                bool software_limits) const;
  void ApplySoftwareResolutionCapLocked();
  bool RecoverFromD3D11FailureLocked(bool device_lost,
                                       const char* reason,
                                       bool permanently_disable_d3d11);
  bool RecoverAfterDrainFailureLocked(bool async_pumped,
                                      bool force_d3d11_recovery,
                                      const char* d3d11_reason,
                                      const char* hw_reason);
  int PumpAndDrainAsyncLocked(size_t attempts, bool* pumped_out);
  bool ConvertD3D11FrameLocked(const D3D11TextureBufferInterface& frame,
                               int64_t sample_time_100ns,
                               int64_t sample_duration_100ns,
                               IMFSample** output,
                               bool* device_lost);
  bool ConvertFrame(const webrtc::I420BufferInterface& frame,
                    int64_t sample_time_100ns,
                    int64_t sample_duration_100ns,
                    IMFSample** output);
  bool ConvertFrameWithLibyuv(const webrtc::I420BufferInterface& frame,
                              int64_t sample_time_100ns,
                              int64_t sample_duration_100ns,
                              IMFSample** output);
  bool ConfigureTransform();
  bool ConfigureEncoderForQualityLocked(
      bool hardware,
      const D3d11RebindTarget* d3d11_target = nullptr);
  bool TryAcceptCompatibleOutputType();
  void ResetHardwareStallCountersLocked();
  int64_t NowMs() const;
  bool Reconfigure();
  bool FallbackToSoftware(const char* reason);
  bool SetCodecValue(const GUID& key, VARIANT value);
  bool PumpAsyncEvents(
      size_t attempts,
      bool wait_for_input,
      std::optional<std::chrono::steady_clock::time_point> deadline =
          std::nullopt,
      bool stop_on_drain_complete = false);
  bool WaitForAsyncInput(size_t attempts);
  int DrainAsyncTransform(size_t attempts);
  int DrainOutput(bool allow_stream_change_fallback = true);
  int DeliverSample(IMFSample* sample);
  void RequestKeyFrame();
  void SyncHighResolutionTimerLocked();
  void PublishDiagnostics() const;

  int InitEncodeLocked(const webrtc::VideoCodec* codec_settings,
                       const Settings& settings);
  mutable std::mutex mutex_;
  Microsoft::WRL::ComPtr<IMFTransform> transform_;
  Microsoft::WRL::ComPtr<IMFTransform> video_processor_;
  Microsoft::WRL::ComPtr<ICodecAPI> codec_api_;
  Microsoft::WRL::ComPtr<IMFMediaEventGenerator> event_generator_;
  webrtc::scoped_refptr<webrtc::I420Buffer> scaled_i420_;
  webrtc::EncodedImageCallback* callback_ = nullptr;
  std::deque<PendingFrame> pending_;
  int width_ = 0;
  int height_ = 0;
  int source_width_ = 0;
  int source_height_ = 0;
  int fps_ = 30;
  int configured_mft_fps_ = 0;
  uint32_t bitrate_bps_ = kInitialVideoBitrateBps;
  uint32_t reserved_bitrate_bps_ = 0;
  bool initialized_ = false;
  const bool prefer_hardware_;
  // Once a hardware transform fails its output/throughput gate, rate-driven
  // reconfiguration must not silently reactivate the same unstable MFT. A
  // runtime failure also burns the process-level fuse so replacement encoder
  // objects cannot thrash the same driver during this worker lifetime.
  bool hardware_disqualified_ = false;
  bool hardware_resolution_capped_ = false;
  int hardware_max_fps_ = 0;
  int software_max_fps_ = 0;
  bool hardware_ = false;
  bool mft_d3d11_aware_ = false;
  bool d3d11_zero_copy_disqualified_ = false;
  bool d3d11_zero_copy_active_ = false;
  bool d3d_vp_stub_active_ = false;
  bool async_ = false;
  UINT d3d_reset_token_ = 0;
  Microsoft::WRL::ComPtr<IMFDXGIDeviceManager> dxgi_device_manager_;
  Microsoft::WRL::ComPtr<ID3D11Device> d3d_device_;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> d3d_context_;
  Microsoft::WRL::ComPtr<ID3D11VideoDevice> d3d_video_device_;
  Microsoft::WRL::ComPtr<ID3D11VideoContext> d3d_video_context_;
  Microsoft::WRL::ComPtr<ID3D11VideoProcessorEnumerator> d3d_vp_enum_;
  Microsoft::WRL::ComPtr<ID3D11VideoProcessor> d3d_vp_;
  int d3d_vp_src_width_ = 0;
  int d3d_vp_src_height_ = 0;
  int d3d_vp_dst_width_ = 0;
  int d3d_vp_dst_height_ = 0;
  std::shared_ptr<Nv12GpuPool> nv12_gpu_pool_;
  uint64_t d3d11_zero_copy_frames_ = 0;
  uint64_t cpu_fallback_frames_ = 0;
  size_t async_input_requests_ = 0;
  size_t async_output_events_ = 0;
  size_t hardware_stall_polls_ = 0;
  size_t hardware_inputs_without_output_ = 0;
  size_t hardware_output_stream_changes_ = 0;
  size_t consecutive_slow_hardware_frames_ = 0;
  int64_t first_hardware_input_at_ms_ = 0;
  bool hardware_produced_output_ = false;
  bool async_drain_complete_ = false;
  bool force_keyframe_ = true;
  bool reconfigure_pending_ = false;
  bool stream_change_reconfigure_pending_ = false;
  std::atomic<bool> software_fallback_requested_{false};
  SoftwareFallbackState software_fallback_state_ = SoftwareFallbackState::kNone;
  uint64_t software_fallback_seq_ = 0;
  int64_t last_encoded_timestamp_us_ = 0;
  HRESULT last_async_error_hr_ = S_OK;
  HRESULT last_output_error_hr_ = S_OK;
  std::shared_ptr<const TestHooks> test_hooks_;
  MfH264PerformanceDiagnostics performance_;
  mutable MfH264RuntimeDiagnostics diagnostics_;
  std::string session_id_;
  std::optional<ScopedHighResolutionTimer> high_res_timer_;
  QualityPreference preference_{};
  QualitySelection quality_{"1080p30", 1920, 1080, 30,
                            kInitialVideoBitrateBps};
};

class MfH264EncoderFactory final : public webrtc::VideoEncoderFactory {
 public:
  explicit MfH264EncoderFactory(std::string session_id = {});
  std::vector<webrtc::SdpVideoFormat> GetSupportedFormats() const override;
  CodecSupport QueryCodecSupport(
      const webrtc::SdpVideoFormat& format,
      std::optional<std::string> scalability_mode,
      std::optional<webrtc::Resolution> resolution) const override;
  std::unique_ptr<webrtc::VideoEncoder> Create(
      const webrtc::Environment& env,
      const webrtc::SdpVideoFormat& format) override;

 private:
  const std::string session_id_;
};

}  // namespace imcodes::rd

#endif  // IMCODES_REMOTE_DESKTOP_MF_H264_ENCODER_H_
