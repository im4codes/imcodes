#include "third_party/imcodes_remote_desktop/mf_h264_encoder.h"

#include <windows.h>
#include <d3d11.h>
#include <d3d11_4.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstring>
#include <iomanip>
#include <iostream>
#include <iterator>
#include <thread>
#include <vector>

#include <mfapi.h>

#include "api/make_ref_counted.h"
#include "api/video/i420_buffer.h"
#include "api/video/video_frame.h"
#include "api/video/video_frame_buffer.h"
#include "api/units/data_rate.h"
#include "modules/video_coding/include/video_error_codes.h"
#include "test/gtest.h"

namespace imcodes::rd {
namespace {

uint64_t FileTimeTicks(const FILETIME& value) {
  ULARGE_INTEGER ticks{};
  ticks.LowPart = value.dwLowDateTime;
  ticks.HighPart = value.dwHighDateTime;
  return ticks.QuadPart;
}

double CurrentProcessCpuSeconds() {
  FILETIME created{};
  FILETIME exited{};
  FILETIME kernel{};
  FILETIME user{};
  if (!GetProcessTimes(GetCurrentProcess(), &created, &exited, &kernel,
                       &user)) {
    return 0.0;
  }
  return static_cast<double>(FileTimeTicks(kernel) + FileTimeTicks(user)) /
         10'000'000.0;
}

bool EncoderBenchmarksEnabled() {
  wchar_t value[8] = {};
  const DWORD length = GetEnvironmentVariableW(
      L"IMCODES_RUN_ENCODER_BENCHMARKS", value, std::size(value));
  return length > 0 && length < std::size(value) && value[0] == L'1';
}

bool EncoderBenchmarkPrefersHardware() {
  wchar_t value[16] = {};
  const DWORD length = GetEnvironmentVariableW(
      L"IMCODES_ENCODER_BENCHMARK_MODE", value, std::size(value));
  return length == 0 || length >= std::size(value) ||
         _wcsicmp(value, L"software") != 0;
}

int64_t SteadyNowMicros() {
  return std::chrono::duration_cast<std::chrono::microseconds>(
             std::chrono::steady_clock::now().time_since_epoch())
      .count();
}

class UnknownNativeFrameBuffer : public webrtc::VideoFrameBuffer {
 public:
  UnknownNativeFrameBuffer(int width, int height)
      : width_(width), height_(height) {}

  Type type() const override { return Type::kNative; }
  std::string storage_representation() const override {
    return "unknown_external_native_v1";
  }
  int width() const override { return width_; }
  int height() const override { return height_; }
  webrtc::scoped_refptr<webrtc::I420BufferInterface> ToI420() override {
    to_i420_calls.fetch_add(1);
    auto buf = webrtc::I420Buffer::Create(width_, height_);
    if (buf) webrtc::I420Buffer::SetBlack(buf.get());
    return buf;
  }

  std::atomic<int> to_i420_calls{0};

 private:
  const int width_;
  const int height_;
};

class TestD3D11TextureBuffer : public D3D11TextureBufferInterface {
 public:
  TestD3D11TextureBuffer(Microsoft::WRL::ComPtr<ID3D11Device> device,
                         Microsoft::WRL::ComPtr<ID3D11DeviceContext> context,
                         Microsoft::WRL::ComPtr<ID3D11Texture2D> texture,
                         int tex_width,
                         int tex_height,
                         int rotation_degrees = 0)
      : device_(std::move(device)),
        context_(std::move(context)),
        texture_(std::move(texture)),
        tex_width_(tex_width),
        tex_height_(tex_height),
        rotation_degrees_(rotation_degrees) {}

  Type type() const override { return Type::kNative; }
  std::string storage_representation() const override {
    return std::string(kD3D11TextureBufferStorageTag);
  }
  int width() const override {
    return (rotation_degrees_ == 90 || rotation_degrees_ == 270) ? tex_height_
                                                                 : tex_width_;
  }
  int height() const override {
    return (rotation_degrees_ == 90 || rotation_degrees_ == 270) ? tex_width_
                                                                 : tex_height_;
  }
  webrtc::scoped_refptr<webrtc::I420BufferInterface> ToI420() override {
    to_i420_calls.fetch_add(1);
    auto buf = webrtc::I420Buffer::Create(width(), height());
    if (buf) webrtc::I420Buffer::SetBlack(buf.get());
    return buf;
  }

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

  std::atomic<int> to_i420_calls{0};

 private:
  Microsoft::WRL::ComPtr<ID3D11Device> device_;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> context_;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> texture_;
  const int tex_width_;
  const int tex_height_;
  const int rotation_degrees_;
};

bool CreateTestD3D11DeviceAndTexture(
    int width,
    int height,
    Microsoft::WRL::ComPtr<ID3D11Device>* out_device,
    Microsoft::WRL::ComPtr<ID3D11DeviceContext>* out_context,
    Microsoft::WRL::ComPtr<ID3D11Texture2D>* out_texture) {
  const D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1,
                                      D3D_FEATURE_LEVEL_11_0,
                                      D3D_FEATURE_LEVEL_10_1,
                                      D3D_FEATURE_LEVEL_10_0};
  D3D_FEATURE_LEVEL selected{};
  const UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
  for (D3D_DRIVER_TYPE type :
       {D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP}) {
    if (SUCCEEDED(D3D11CreateDevice(nullptr, type, nullptr, flags, levels,
                                    ARRAYSIZE(levels), D3D11_SDK_VERSION,
                                    out_device->ReleaseAndGetAddressOf(),
                                    &selected,
                                    out_context->ReleaseAndGetAddressOf()))) {
      Microsoft::WRL::ComPtr<ID3D11Multithread> mt;
      if (SUCCEEDED((*out_device).As(&mt)) && mt) {
        mt->SetMultithreadProtected(TRUE);
      }
      D3D11_TEXTURE2D_DESC desc{};
      desc.Width = static_cast<UINT>(width);
      desc.Height = static_cast<UINT>(height);
      desc.MipLevels = 1;
      desc.ArraySize = 1;
      desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
      desc.SampleDesc.Count = 1;
      desc.Usage = D3D11_USAGE_DEFAULT;
      desc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
      std::vector<uint8_t> bgra(static_cast<size_t>(width) * height * 4, 180);
      D3D11_SUBRESOURCE_DATA init{};
      init.pSysMem = bgra.data();
      init.SysMemPitch = static_cast<UINT>(width * 4);
      return SUCCEEDED((*out_device)
                           ->CreateTexture2D(&desc, &init,
                                             out_texture->ReleaseAndGetAddressOf()));
    }
  }
  return false;
}

class RecordingCallback final : public webrtc::EncodedImageCallback {
 public:
  Result OnEncodedImage(
      const webrtc::EncodedImage& image,
      const webrtc::CodecSpecificInfo*) override {
    const int previous = frames.fetch_add(1);
    const int64_t delivered_at_us = SteadyNowMicros();
    if (previous == 0) first_delivery_us.store(delivered_at_us);
    last_delivery_us.store(delivered_at_us);
    bytes += image.size();
    keyframe = keyframe || image.IsKey();
    return Result(Result::OK);
  }

  void OnFrameDropped(uint32_t, int, bool) override { dropped++; }

  std::atomic<int> frames{0};
  std::atomic<int64_t> first_delivery_us{0};
  std::atomic<int64_t> last_delivery_us{0};
  std::atomic<size_t> bytes{0};
  std::atomic<bool> keyframe{false};
  std::atomic<int> dropped{0};
};

class MfH264EncoderTest : public testing::Test {
 protected:
  static void SetUpTestSuite() {
    ASSERT_TRUE(SUCCEEDED(CoInitializeEx(nullptr, COINIT_MULTITHREADED)));
    ASSERT_TRUE(SUCCEEDED(MFStartup(MF_VERSION, MFSTARTUP_FULL)));
  }

  static void TearDownTestSuite() {
    MFShutdown();
    CoUninitialize();
  }

  static void RunSyntheticEncode(bool prefer_hardware) {
    MfH264Encoder encoder(prefer_hardware);
    RecordingCallback callback;
    webrtc::VideoCodec codec;
    codec.codecType = webrtc::kVideoCodecH264;
    codec.width = 1280;
    codec.height = 720;
    codec.startBitrate = 350;
    codec.minBitrate = 350;
    codec.maxBitrate = 8000;
    codec.maxFramerate = 30;
    codec.numberOfSimulcastStreams = 1;
    codec.mode = webrtc::VideoCodecMode::kScreensharing;
    codec.active = true;
    ASSERT_EQ(encoder.RegisterEncodeCompleteCallback(&callback),
              WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(encoder.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);
    const MfH264RuntimeDiagnostics diagnostics =
        GetMfH264RuntimeDiagnostics();
    EXPECT_TRUE(diagnostics.initialized);
    std::cout << "ENCODER_CLASS="
              << (diagnostics.hardware ? "hardware" : "software")
              << ";PREFER_HARDWARE=" << (prefer_hardware ? "true" : "false")
              << std::endl;
    if (!prefer_hardware) EXPECT_FALSE(diagnostics.hardware);
    EXPECT_EQ(diagnostics.width, 640);
    EXPECT_EQ(diagnostics.height, 360);

    auto buffer = webrtc::I420Buffer::Create(1280, 720);
    std::memset(buffer->MutableDataY(), 16,
                static_cast<size_t>(buffer->StrideY()) * buffer->height());
    std::memset(buffer->MutableDataU(), 128,
                static_cast<size_t>(buffer->StrideU()) *
                    ((buffer->height() + 1) / 2));
    std::memset(buffer->MutableDataV(), 128,
                static_cast<size_t>(buffer->StrideV()) *
                    ((buffer->height() + 1) / 2));
    for (int index = 0; index < 30 && callback.frames.load() == 0; ++index) {
      webrtc::VideoFrame frame = webrtc::VideoFrame::Builder()
          .set_video_frame_buffer(buffer)
          .set_timestamp_us(static_cast<int64_t>(index + 1) * 200'000)
          .set_rtp_timestamp(static_cast<uint32_t>(index + 1) * 18'000)
          .set_ntp_time_ms((index + 1) * 200)
          .build();
      const std::vector<webrtc::VideoFrameType> frame_types = {
          index == 0 ? webrtc::VideoFrameType::kVideoFrameKey
                     : webrtc::VideoFrameType::kVideoFrameDelta};
      ASSERT_EQ(encoder.Encode(frame, &frame_types), WEBRTC_VIDEO_CODEC_OK);
      Sleep(5);
    }
    EXPECT_EQ(encoder.Release(), WEBRTC_VIDEO_CODEC_OK);
    const MfH264RuntimeDiagnostics final_diagnostics =
        GetMfH264RuntimeDiagnostics();
    std::cout << "ENCODER_FINAL_CLASS="
              << (final_diagnostics.hardware ? "hardware" : "software")
              << ";PREFER_HARDWARE="
              << (prefer_hardware ? "true" : "false") << std::endl;
    EXPECT_GT(callback.frames.load(), 0);
    EXPECT_GT(callback.bytes.load(), 0u);
    EXPECT_TRUE(callback.keyframe.load());
  }

  static void RunPacedBenchmark(const char* scenario,
                                int source_width,
                                int source_height,
                                int target_bitrate_kbps,
                                bool active_content,
                                int frame_count,
                                double minimum_output_fps = 27.0) {
    const bool prefer_hardware = EncoderBenchmarkPrefersHardware();
    MfH264Encoder encoder(prefer_hardware);
    RecordingCallback callback;
    webrtc::VideoCodec codec;
    codec.codecType = webrtc::kVideoCodecH264;
    codec.width = source_width;
    codec.height = source_height;
    codec.startBitrate = target_bitrate_kbps;
    codec.minBitrate = 350;
    codec.maxBitrate = 8000;
    codec.maxFramerate = 30;
    codec.numberOfSimulcastStreams = 1;
    codec.mode = webrtc::VideoCodecMode::kScreensharing;
    codec.active = true;
    ASSERT_EQ(encoder.RegisterEncodeCompleteCallback(&callback),
              WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(encoder.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);
    const MfH264RuntimeDiagnostics initial = GetMfH264RuntimeDiagnostics();
    ASSERT_TRUE(initial.initialized);
    const int64_t frame_interval_us =
        1'000'000 / std::max(1, initial.fps);
    const uint32_t rtp_interval =
        static_cast<uint32_t>(90'000 / std::max(1, initial.fps));

    auto buffer = webrtc::I420Buffer::Create(source_width, source_height);
    std::memset(buffer->MutableDataY(), 16,
                static_cast<size_t>(buffer->StrideY()) * buffer->height());
    std::memset(buffer->MutableDataU(), 128,
                static_cast<size_t>(buffer->StrideU()) *
                    ((buffer->height() + 1) / 2));
    std::memset(buffer->MutableDataV(), 128,
                static_cast<size_t>(buffer->StrideV()) *
                    ((buffer->height() + 1) / 2));

    const double cpu_start = CurrentProcessCpuSeconds();
    const auto wall_start = std::chrono::steady_clock::now();
    double encode_call_ms_total = 0.0;
    double encode_call_ms_max = 0.0;
    for (int index = 0; index < frame_count; ++index) {
      const auto deadline = wall_start +
          std::chrono::microseconds(static_cast<int64_t>(index) *
                                    frame_interval_us);
      std::this_thread::sleep_until(deadline);
      if (active_content) {
        // Synthetic changing pixels only. This neither captures nor reads the
        // user's desktop while still forcing the encoder off its static path.
        std::memset(buffer->MutableDataY(), 16 + (index % 200),
                    static_cast<size_t>(buffer->StrideY()) *
                        buffer->height());
      }
      webrtc::VideoFrame frame = webrtc::VideoFrame::Builder()
          .set_video_frame_buffer(buffer)
          .set_timestamp_us(static_cast<int64_t>(index + 1) *
                            frame_interval_us)
          .set_rtp_timestamp(static_cast<uint32_t>(index + 1) * rtp_interval)
          .set_ntp_time_ms(static_cast<int64_t>(index + 1) * 1000 /
                           std::max(1, initial.fps))
          .build();
      const std::vector<webrtc::VideoFrameType> frame_types = {
          index == 0 ? webrtc::VideoFrameType::kVideoFrameKey
                     : webrtc::VideoFrameType::kVideoFrameDelta};
      const auto encode_start = std::chrono::steady_clock::now();
      const int encode_result = encoder.Encode(frame, &frame_types);
      const double encode_call_ms =
          std::chrono::duration<double, std::milli>(
              std::chrono::steady_clock::now() - encode_start)
              .count();
      encode_call_ms_total += encode_call_ms;
      encode_call_ms_max = std::max(encode_call_ms_max, encode_call_ms);
      ASSERT_EQ(encode_result, WEBRTC_VIDEO_CODEC_OK);
    }
    const auto submit_end = std::chrono::steady_clock::now();
    const int encoded_before_release = callback.frames.load();
    const MfH264PerformanceDiagnostics performance =
        encoder.GetPerformanceDiagnostics();
    const auto release_start = std::chrono::steady_clock::now();
    ASSERT_EQ(encoder.Release(), WEBRTC_VIDEO_CODEC_OK);
    const auto release_end = std::chrono::steady_clock::now();
    const double cpu_end = CurrentProcessCpuSeconds();
    const double submit_seconds =
        std::chrono::duration<double>(submit_end - wall_start).count();
    const double total_seconds =
        std::chrono::duration<double>(release_end - wall_start).count();
    const double release_ms =
        std::chrono::duration<double, std::milli>(release_end - release_start)
            .count();
    SYSTEM_INFO system_info{};
    GetSystemInfo(&system_info);
    const double cpu_percent = system_info.dwNumberOfProcessors == 0
        ? 0.0
        : 100.0 * (cpu_end - cpu_start) / total_seconds /
              system_info.dwNumberOfProcessors;
    const int encoded = callback.frames.load();
    const int64_t first_delivery_us = callback.first_delivery_us.load();
    const int64_t last_delivery_us = callback.last_delivery_us.load();
    const double delivery_span_seconds =
        encoded > 1 && last_delivery_us > first_delivery_us
            ? (last_delivery_us - first_delivery_us) / 1'000'000.0
            : 0.0;
    const double output_fps = delivery_span_seconds > 0.0
        ? (encoded - 1) / delivery_span_seconds
        : 0.0;
    const double submit_fps = frame_count / submit_seconds;
    const double output_bitrate_bps =
        callback.bytes.load() * 8.0 / std::max(delivery_span_seconds, 0.001);
    const double dropped_percent =
        100.0 * (frame_count - encoded) / frame_count;
    const MfH264RuntimeDiagnostics final = GetMfH264RuntimeDiagnostics();
    std::cout << std::fixed << std::setprecision(2)
              << "ENCODER_BENCHMARK;scenario=" << scenario
              << ";initial_encoder="
              << (initial.hardware ? "hardware" : "software")
              << ";encoder=" << (final.hardware ? "hardware" : "software")
              << ";resolution=" << initial.width << 'x' << initial.height
              << ";target_fps=" << initial.fps
              << ";submitted=" << frame_count
              << ";encoded=" << encoded
              << ";encoded_before_release=" << encoded_before_release
              << ";submit_s=" << submit_seconds
              << ";submit_fps=" << submit_fps
              << ";encode_call_ms_avg="
              << encode_call_ms_total / frame_count
              << ";encode_call_ms_max=" << encode_call_ms_max
              << ";conversion_ms_avg="
              << performance.conversion_us / 1000.0 /
                     std::max<uint64_t>(performance.encode_calls, 1)
              << ";input_wait_ms_avg="
              << performance.input_wait_us / 1000.0 /
                     std::max<uint64_t>(performance.encode_calls, 1)
              << ";process_input_ms_avg="
              << performance.process_input_us / 1000.0 /
                     std::max<uint64_t>(performance.encode_calls, 1)
              << ";output_pump_ms_avg="
              << performance.output_pump_us / 1000.0 /
                     std::max<uint64_t>(performance.encode_calls, 1)
              << ";delivery_span_s=" << delivery_span_seconds
              << ";output_fps=" << output_fps
              << ";release_ms=" << release_ms
              << ";bitrate_bps=" << output_bitrate_bps
              << ";dropped_percent=" << dropped_percent
              << ";process_cpu_percent=" << cpu_percent << std::endl;

    EXPECT_GE(encoded, frame_count * 97 / 100);
    EXPECT_GE(output_fps, minimum_output_fps);
    EXPECT_LE(dropped_percent, 3.0);
    EXPECT_TRUE(callback.keyframe.load());
  }
};

TEST_F(MfH264EncoderTest, ConvertsScalesAndEncodesSyntheticFrame) {
  RunSyntheticEncode(true);
}

TEST_F(MfH264EncoderTest, UsesApprovedSoftwareMftFallback) {
  RunSyntheticEncode(false);
}

TEST_F(MfH264EncoderTest,
       IndependentEncodersKeepPreferencesAndRegistryOwnership) {
  SetMfH264QualityPreference(QualityPreference{});
  auto first = std::make_unique<MfH264Encoder>(false, "viewer-a");
  auto second = std::make_unique<MfH264Encoder>(false, "viewer-b");
  RecordingCallback first_callback;
  RecordingCallback second_callback;
  webrtc::VideoCodec first_codec;
  first_codec.codecType = webrtc::kVideoCodecH264;
  first_codec.width = 1920;
  first_codec.height = 1080;
  first_codec.startBitrate = 6000;
  first_codec.minBitrate = 350;
  first_codec.maxBitrate = 8000;
  first_codec.maxFramerate = 30;
  first_codec.numberOfSimulcastStreams = 1;
  first_codec.mode = webrtc::VideoCodecMode::kScreensharing;
  first_codec.active = true;
  const webrtc::VideoEncoder::Settings settings(
      webrtc::VideoEncoder::Capabilities(false), 2, 1200);
  ASSERT_EQ(first->RegisterEncodeCompleteCallback(&first_callback),
            WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(second->RegisterEncodeCompleteCallback(&second_callback),
            WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(first->InitEncode(&first_codec, settings), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(second->InitEncode(&first_codec, settings), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(GetMfH264ActiveEncoderCount(), 2u);
  QualityPreference first_preference;
  first_preference.max_height = 1080;
  first_preference.max_fps = 30;
  first_preference.max_bitrate_bps = 7'000'000;
  QualityPreference second_preference;
  second_preference.max_height = 1080;
  second_preference.max_fps = 30;
  second_preference.max_bitrate_bps = 6'500'000;
  SetMfH264QualityPreferenceForSession("viewer-a", first_preference);
  SetMfH264QualityPreferenceForSession("viewer-b", second_preference);
  webrtc::VideoEncoder::RateControlParameters first_rates;
  ASSERT_TRUE(first_rates.bitrate.SetBitrate(0, 0, 8'000'000));
  first->SetRates(first_rates);
  webrtc::VideoEncoder::RateControlParameters second_rates;
  ASSERT_TRUE(second_rates.bitrate.SetBitrate(0, 0, 8'000'000));
  second->SetRates(second_rates);
  ASSERT_TRUE(GetMfH264RuntimeDiagnosticsForSession("viewer-a"));
  ASSERT_TRUE(GetMfH264RuntimeDiagnosticsForSession("viewer-b"));
  const MfH264RuntimeDiagnostics first_quality = first->GetRuntimeDiagnostics();
  const MfH264RuntimeDiagnostics second_quality = second->GetRuntimeDiagnostics();
  // Same 1080p30 rung, different BWE targets: matching by preset/size/fps
  // would return the wrong encoder for one peer. The per-session binding must
  // preserve each viewer's own cap and actual bitrate.
  EXPECT_EQ(first_quality.height, 1080);
  EXPECT_EQ(second_quality.height, 1080);
  EXPECT_EQ(first_quality.fps, 30);
  EXPECT_EQ(second_quality.fps, 30);
  EXPECT_LE(first_quality.bitrate_bps, 7'000'000u);
  EXPECT_LE(second_quality.bitrate_bps, 6'500'000u);
  EXPECT_NE(first_quality.bitrate_bps, second_quality.bitrate_bps);

  ASSERT_EQ(first->Release(), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(GetMfH264ActiveEncoderCount(), 1u);
  const MfH264RuntimeDiagnostics surviving = second->GetRuntimeDiagnostics();
  EXPECT_EQ(surviving.height, second_quality.height);
  EXPECT_EQ(surviving.bitrate_bps, second_quality.bitrate_bps);
  EXPECT_EQ(second->Release(), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(GetMfH264ActiveEncoderCount(), 0u);
}

TEST_F(MfH264EncoderTest, SingleViewerPreferenceAndFeedbackRemainBound) {
  MfH264Encoder encoder(false, "single-viewer");
  RecordingCallback callback;
  webrtc::VideoCodec codec;
  codec.codecType = webrtc::kVideoCodecH264;
  codec.width = 1920;
  codec.height = 1080;
  codec.startBitrate = 6000;
  codec.minBitrate = 350;
  codec.maxBitrate = 8000;
  codec.maxFramerate = 30;
  codec.numberOfSimulcastStreams = 1;
  codec.mode = webrtc::VideoCodecMode::kScreensharing;
  codec.active = true;
  ASSERT_EQ(encoder.RegisterEncodeCompleteCallback(&callback),
            WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(encoder.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(GetMfH264ActiveEncoderCount(), 1u);
  QualityPreference preference;
  // A per-viewer preference may request a smaller rung, but the encoder's
  // current contract keeps the negotiated output at the 1080p floor.
  preference.max_height = 360;
  preference.max_fps = 15;
  preference.max_bitrate_bps = 700'000;
  SetMfH264QualityPreferenceForSession("single-viewer", preference);
  const MfH264RuntimeDiagnostics diagnostics =
      encoder.GetRuntimeDiagnostics();
  EXPECT_EQ(diagnostics.height, 1080);
  EXPECT_LE(diagnostics.fps, 15);
  EXPECT_LE(diagnostics.bitrate_bps, 700'000u);
  EXPECT_EQ(encoder.Release(), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(GetMfH264ActiveEncoderCount(), 0u);
}

TEST_F(MfH264EncoderTest,
       LazyPeerDoesNotBorrowTheOnlyOtherEncodersQualityDecision) {
  MfH264RuntimeDiagnostics other;
  other.initialized = true;
  other.preset = "1080p30";
  other.width = 1920;
  other.height = 1080;
  other.fps = 30;
  other.bitrate_bps = 7'000'000;
  const imcodes::remote_desktop::common::QualitySelection
      joining_peer_selection{
      "720p30", {1280, 720}, 30, 2'000'000, 2'000'000};

  const MfH264QualityDecision decision = EvaluateMfH264QualityDecision(
      std::nullopt, joining_peer_selection, 1, false);
  EXPECT_TRUE(decision.accepted);
  EXPECT_FALSE(decision.has_encoder_bitrate);
}

TEST_F(MfH264EncoderTest, SinglePeerStillRejectsAnActualQualityMismatch) {
  MfH264RuntimeDiagnostics own;
  own.initialized = true;
  own.preset = "1080p30";
  own.width = 1920;
  own.height = 1080;
  own.fps = 30;
  own.bitrate_bps = 6'000'000;
  const imcodes::remote_desktop::common::QualitySelection mismatched{
      "1080p30", {1920, 1080}, 30, 4'000'000, 6'000'000};

  const MfH264QualityDecision decision = EvaluateMfH264QualityDecision(
      own, mismatched, 1, false);
  EXPECT_FALSE(decision.accepted);
  EXPECT_TRUE(decision.has_encoder_bitrate);
  EXPECT_EQ(decision.encoder_bitrate_bps, 6'000'000u);
}

TEST_F(MfH264EncoderTest, SustainsPacedProductionLadder) {
  if (!EncoderBenchmarksEnabled()) {
    GTEST_SKIP() << "set IMCODES_RUN_ENCODER_BENCHMARKS=1 on a lab node";
  }
  RunPacedBenchmark("active_720p30", 1920, 1080, 3000, true, 180);
  RunPacedBenchmark("active_1080p30", 1920, 1080, 6000, true, 180);
  RunPacedBenchmark("static_1080p30", 1920, 1080, 6000, false, 180);
  RunPacedBenchmark("active_2160p_to_1080p30", 3840, 2160, 6000, true,
                    180);
  RunPacedBenchmark("active_2160p15_probe", 3840, 2160, 8000, true, 90,
                    13.5);
  RunPacedBenchmark("static_2160p15_probe", 3840, 2160, 8000, false, 90,
                    13.5);
}

TEST_F(MfH264EncoderTest, UnknownNativeBufferFallsBackSafelyToToI420) {
  for (const bool prefer_hardware : {false, true}) {
    MfH264Encoder encoder(prefer_hardware);
    RecordingCallback callback;
    webrtc::VideoCodec codec{};
    codec.codecType = webrtc::kVideoCodecH264;
    codec.width = 1280;
    codec.height = 720;
    codec.startBitrate = 1500;
    codec.minBitrate = 350;
    codec.maxBitrate = 8000;
    codec.maxFramerate = 30;
    codec.numberOfSimulcastStreams = 1;
    codec.mode = webrtc::VideoCodecMode::kScreensharing;
    codec.active = true;
    ASSERT_EQ(encoder.RegisterEncodeCompleteCallback(&callback),
              WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(encoder.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);
    auto unknown = webrtc::make_ref_counted<UnknownNativeFrameBuffer>(1280, 720);
    for (int i = 0; i < 20 && callback.frames.load() == 0; ++i) {
      webrtc::VideoFrame frame = webrtc::VideoFrame::Builder()
          .set_video_frame_buffer(unknown)
          .set_timestamp_us(static_cast<int64_t>(i + 1) * 50'000)
          .set_rtp_timestamp(static_cast<uint32_t>(i + 1) * 4'500)
          .set_ntp_time_ms((i + 1) * 50)
          .build();
      const std::vector<webrtc::VideoFrameType> frame_types = {
          i == 0 ? webrtc::VideoFrameType::kVideoFrameKey
                 : webrtc::VideoFrameType::kVideoFrameDelta};
      ASSERT_EQ(encoder.Encode(frame, &frame_types), WEBRTC_VIDEO_CODEC_OK);
      Sleep(5);
    }
    const MfH264RuntimeDiagnostics diag = encoder.GetRuntimeDiagnostics();
    EXPECT_GT(unknown->to_i420_calls.load(), 0);
    EXPECT_EQ(diag.d3d11_zero_copy_frames, 0u);
    EXPECT_GT(diag.cpu_fallback_frames, 0u);
    EXPECT_EQ(encoder.Release(), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_GT(callback.frames.load(), 0);
    EXPECT_TRUE(callback.keyframe.load());
  }
}

TEST_F(MfH264EncoderTest,
       D3D11NativeBufferSupportsZeroCopyOrCleanCpuFallbackAndMultiViewer) {
  Microsoft::WRL::ComPtr<ID3D11Device> device_a;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> ctx_a;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> tex_a;
  ASSERT_TRUE(CreateTestD3D11DeviceAndTexture(1280, 720, &device_a, &ctx_a,
                                              &tex_a));
  auto native_a = webrtc::make_ref_counted<TestD3D11TextureBuffer>(
      device_a, ctx_a, tex_a, 1280, 720, 0);

  // 1. Software mode never attempts D3D11 zero-copy and cleanly uses ToI420().
  {
    MfH264Encoder sw_encoder(false, "sw-d3d11-fallback");
    RecordingCallback sw_cb;
    webrtc::VideoCodec codec{};
    codec.codecType = webrtc::kVideoCodecH264;
    codec.width = 1280;
    codec.height = 720;
    codec.startBitrate = 350;
    codec.minBitrate = 350;
    codec.maxBitrate = 8000;
    codec.maxFramerate = 30;
    codec.numberOfSimulcastStreams = 1;
    codec.mode = webrtc::VideoCodecMode::kScreensharing;
    codec.active = true;
    ASSERT_EQ(sw_encoder.RegisterEncodeCompleteCallback(&sw_cb),
              WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(sw_encoder.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);
    EXPECT_FALSE(sw_encoder.GetEncoderInfo().supports_native_handle);
    for (int i = 0; i < 15 && sw_cb.frames.load() == 0; ++i) {
      webrtc::VideoFrame frame = webrtc::VideoFrame::Builder()
          .set_video_frame_buffer(native_a)
          .set_timestamp_us(static_cast<int64_t>(i + 1) * 50'000)
          .set_rtp_timestamp(static_cast<uint32_t>(i + 1) * 4'500)
          .build();
      ASSERT_EQ(sw_encoder.Encode(frame, nullptr), WEBRTC_VIDEO_CODEC_OK);
      Sleep(5);
    }
    const MfH264RuntimeDiagnostics sw_diag = sw_encoder.GetRuntimeDiagnostics();
    EXPECT_FALSE(sw_diag.d3d11_zero_copy_active);
    EXPECT_EQ(sw_diag.d3d11_zero_copy_frames, 0u);
    EXPECT_GT(sw_diag.cpu_fallback_frames, 0u);
    EXPECT_GT(native_a->to_i420_calls.load(), 0);
    EXPECT_EQ(sw_encoder.Release(), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_GT(sw_cb.frames.load(), 0);
  }

  // 2. Hardware mode: I420 privacy frame -> D3D11 zero-copy -> SetRates
  //    reconfigure -> second D3D11 device switch.
  native_a->to_i420_calls.store(0);
  MfH264Encoder hw_encoder(true, "hw-d3d11-primary");
  RecordingCallback hw_cb;
  webrtc::VideoCodec codec{};
  codec.codecType = webrtc::kVideoCodecH264;
  codec.width = 1280;
  codec.height = 720;
  codec.startBitrate = 350;
  codec.minBitrate = 350;
  codec.maxBitrate = 8000;
  codec.maxFramerate = 30;
  codec.numberOfSimulcastStreams = 1;
  codec.mode = webrtc::VideoCodecMode::kScreensharing;
  codec.active = true;
  ASSERT_EQ(hw_encoder.RegisterEncodeCompleteCallback(&hw_cb),
            WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(hw_encoder.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);

  auto i420_initial = webrtc::I420Buffer::Create(1280, 720);
  webrtc::I420Buffer::SetBlack(i420_initial.get());
  ASSERT_EQ(hw_encoder.Encode(
                webrtc::VideoFrame::Builder()
                    .set_video_frame_buffer(i420_initial)
                    .set_timestamp_us(50'000)
                    .set_rtp_timestamp(4'500)
                    .build(),
                nullptr),
            WEBRTC_VIDEO_CODEC_OK);

  int64_t ts_us = 100'000;
  for (int i = 0; i < 20; ++i, ts_us += 50'000) {
    webrtc::VideoFrame frame = webrtc::VideoFrame::Builder()
        .set_video_frame_buffer(native_a)
        .set_timestamp_us(ts_us)
        .set_rtp_timestamp(static_cast<uint32_t>(ts_us / 1000 * 90))
        .build();
    ASSERT_EQ(hw_encoder.Encode(frame, nullptr), WEBRTC_VIDEO_CODEC_OK);
    Sleep(5);
  }
  const MfH264RuntimeDiagnostics mid_diag = hw_encoder.GetRuntimeDiagnostics();
  std::cout << "D3D11_HW_MID;hardware=" << (mid_diag.hardware ? "true" : "false")
            << ";zero_copy_active="
            << (mid_diag.d3d11_zero_copy_active ? "true" : "false")
            << ";zero_copy_frames=" << mid_diag.d3d11_zero_copy_frames
            << ";cpu_fallback_frames=" << mid_diag.cpu_fallback_frames
            << ";native_to_i420_calls=" << native_a->to_i420_calls.load()
            << std::endl;
  if (mid_diag.d3d11_zero_copy_active) {
    EXPECT_GT(mid_diag.d3d11_zero_copy_frames, 0u);
    EXPECT_EQ(native_a->to_i420_calls.load(), 0);
  }

  // Trigger resolution reconfigure (350 kbps 360p -> 3000 kbps 720p) while
  // continuing D3D11 native input.
  webrtc::VideoEncoder::RateControlParameters bump;
  ASSERT_TRUE(bump.bitrate.SetBitrate(0, 0, 3'000'000));
  bump.framerate_fps = 30.0;
  hw_encoder.SetRates(bump);
  for (int i = 0; i < 10; ++i, ts_us += 50'000) {
    webrtc::VideoFrame frame = webrtc::VideoFrame::Builder()
        .set_video_frame_buffer(native_a)
        .set_timestamp_us(ts_us)
        .set_rtp_timestamp(static_cast<uint32_t>(ts_us / 1000 * 90))
        .build();
    ASSERT_EQ(hw_encoder.Encode(frame, nullptr), WEBRTC_VIDEO_CODEC_OK);
    Sleep(5);
  }

  // Switch to a second independent ID3D11Device mid-stream.
  Microsoft::WRL::ComPtr<ID3D11Device> device_b;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> ctx_b;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> tex_b;
  ASSERT_TRUE(CreateTestD3D11DeviceAndTexture(1280, 720, &device_b, &ctx_b,
                                              &tex_b));
  auto native_b = webrtc::make_ref_counted<TestD3D11TextureBuffer>(
      device_b, ctx_b, tex_b, 1280, 720, 0);
  for (int i = 0; i < 10; ++i, ts_us += 50'000) {
    webrtc::VideoFrame frame = webrtc::VideoFrame::Builder()
        .set_video_frame_buffer(native_b)
        .set_timestamp_us(ts_us)
        .set_rtp_timestamp(static_cast<uint32_t>(ts_us / 1000 * 90))
        .build();
    ASSERT_EQ(hw_encoder.Encode(frame, nullptr), WEBRTC_VIDEO_CODEC_OK);
    Sleep(5);
  }
  const MfH264RuntimeDiagnostics final_diag =
      hw_encoder.GetRuntimeDiagnostics();
  if (final_diag.d3d11_zero_copy_active) {
    EXPECT_GT(final_diag.d3d11_zero_copy_frames,
              mid_diag.d3d11_zero_copy_frames);
    EXPECT_EQ(native_b->to_i420_calls.load(), 0);
  }
  EXPECT_EQ(hw_encoder.Release(), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_GT(hw_cb.frames.load(), 0);
  EXPECT_TRUE(hw_cb.keyframe.load());

  // 3. Two concurrent viewers encoding the SAME shared D3D11 buffer.
  MfH264Encoder viewer_1(true, "viewer-gpu-1");
  MfH264Encoder viewer_2(true, "viewer-gpu-2");
  RecordingCallback cb_1;
  RecordingCallback cb_2;
  ASSERT_EQ(viewer_1.RegisterEncodeCompleteCallback(&cb_1),
            WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(viewer_2.RegisterEncodeCompleteCallback(&cb_2),
            WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(viewer_1.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(viewer_2.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);
  for (int i = 0; i < 20; ++i) {
    webrtc::VideoFrame frame = webrtc::VideoFrame::Builder()
        .set_video_frame_buffer(native_a)
        .set_timestamp_us(static_cast<int64_t>(i + 1) * 50'000)
        .set_rtp_timestamp(static_cast<uint32_t>(i + 1) * 4'500)
        .build();
    ASSERT_EQ(viewer_1.Encode(frame, nullptr), WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(viewer_2.Encode(frame, nullptr), WEBRTC_VIDEO_CODEC_OK);
    Sleep(5);
  }
  EXPECT_EQ(viewer_1.Release(), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(viewer_2.Release(), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_GT(cb_1.frames.load(), 0);
  EXPECT_GT(cb_2.frames.load(), 0);

  // 4. Rotated D3D11 native frame falls back safely via ToI420().
  auto rotated_native = webrtc::make_ref_counted<TestD3D11TextureBuffer>(
      device_a, ctx_a, tex_a, 1280, 720, 90);
  MfH264Encoder rot_encoder(true, "hw-d3d11-rotated");
  RecordingCallback rot_cb;
  webrtc::VideoCodec rot_codec = codec;
  rot_codec.width = 720;
  rot_codec.height = 1280;
  ASSERT_EQ(rot_encoder.RegisterEncodeCompleteCallback(&rot_cb),
            WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(rot_encoder.InitEncode(
                &rot_codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);
  for (int i = 0; i < 15 && rot_cb.frames.load() == 0; ++i) {
    webrtc::VideoFrame frame = webrtc::VideoFrame::Builder()
        .set_video_frame_buffer(rotated_native)
        .set_timestamp_us(static_cast<int64_t>(i + 1) * 50'000)
        .set_rtp_timestamp(static_cast<uint32_t>(i + 1) * 4'500)
        .build();
    ASSERT_EQ(rot_encoder.Encode(frame, nullptr), WEBRTC_VIDEO_CODEC_OK);
    Sleep(5);
  }
  const MfH264RuntimeDiagnostics rot_diag = rot_encoder.GetRuntimeDiagnostics();
  EXPECT_GT(rotated_native->to_i420_calls.load(), 0);
  EXPECT_EQ(rot_diag.d3d11_zero_copy_frames, 0u);
  EXPECT_GT(rot_diag.cpu_fallback_frames, 0u);
  EXPECT_EQ(rot_encoder.Release(), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_GT(rot_cb.frames.load(), 0);
}

}  // namespace
}  // namespace imcodes::rd
