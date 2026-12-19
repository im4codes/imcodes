#include "third_party/imcodes_remote_desktop/mf_h264_encoder.h"

#include <windows.h>
#include <codecapi.h>
#include <d3d11.h>
#include <d3d11_4.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfobjects.h>
#include <mftransform.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstring>
#include <iomanip>
#include <initializer_list>
#include <iostream>
#include <iterator>
#include <thread>
#include <tuple>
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

bool ForceWarpD3D11ForTest() {
  wchar_t value[8] = {};
  const DWORD length = GetEnvironmentVariableW(
      L"IMCODES_TEST_FORCE_D3D11_WARP", value, std::size(value));
  return length > 0 && length < std::size(value) && value[0] == L'1';
}

bool WarpHasRealVideoProcessor(ID3D11Device* device,
                               ID3D11DeviceContext* context) {
  if (!device || !context) return false;
  Microsoft::WRL::ComPtr<ID3D11VideoDevice> video_device;
  Microsoft::WRL::ComPtr<ID3D11VideoContext> video_context;
  if (FAILED(device->QueryInterface(IID_PPV_ARGS(&video_device))) ||
      !video_device ||
      FAILED(context->QueryInterface(IID_PPV_ARGS(&video_context))) ||
      !video_context) {
    return false;
  }
  D3D11_VIDEO_PROCESSOR_CONTENT_DESC desc{};
  desc.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
  desc.InputFrameRate = {30, 1};
  desc.InputWidth = 640;
  desc.InputHeight = 360;
  desc.OutputFrameRate = {30, 1};
  desc.OutputWidth = 640;
  desc.OutputHeight = 360;
  desc.Usage = D3D11_VIDEO_USAGE_OPTIMAL_SPEED;
  Microsoft::WRL::ComPtr<ID3D11VideoProcessorEnumerator> vp_enum;
  if (FAILED(video_device->CreateVideoProcessorEnumerator(&desc, &vp_enum)) ||
      !vp_enum) {
    return false;
  }
  UINT input_support = 0;
  UINT output_support = 0;
  if (FAILED(vp_enum->CheckVideoProcessorFormat(DXGI_FORMAT_B8G8R8A8_UNORM,
                                                &input_support)) ||
      !(input_support & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_INPUT) ||
      FAILED(vp_enum->CheckVideoProcessorFormat(DXGI_FORMAT_NV12,
                                                &output_support)) ||
      !(output_support & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT)) {
    return false;
  }
  Microsoft::WRL::ComPtr<ID3D11VideoProcessor> vp;
  return SUCCEEDED(video_device->CreateVideoProcessor(vp_enum.Get(), 0, &vp)) &&
         vp;
}

bool CreateTestD3D11DeviceAndTextureWithDrivers(
    int width,
    int height,
    std::initializer_list<D3D_DRIVER_TYPE> driver_types,
    Microsoft::WRL::ComPtr<ID3D11Device>* out_device,
    Microsoft::WRL::ComPtr<ID3D11DeviceContext>* out_context,
    Microsoft::WRL::ComPtr<ID3D11Texture2D>* out_texture) {
  const D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1,
                                      D3D_FEATURE_LEVEL_11_0,
                                      D3D_FEATURE_LEVEL_10_1,
                                      D3D_FEATURE_LEVEL_10_0};
  D3D_FEATURE_LEVEL selected{};
  const UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
  for (D3D_DRIVER_TYPE type : driver_types) {
    if (SUCCEEDED(D3D11CreateDevice(nullptr, type, nullptr, flags, levels,
                                    ARRAYSIZE(levels), D3D11_SDK_VERSION,
                                    out_device->ReleaseAndGetAddressOf(),
                                    &selected,
                                    out_context->ReleaseAndGetAddressOf()))) {
      EXPECT_TRUE(EnsureD3D11MultithreadProtected(out_context->Get()));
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

bool CreateTestD3D11DeviceAndTexture(
    int width,
    int height,
    Microsoft::WRL::ComPtr<ID3D11Device>* out_device,
    Microsoft::WRL::ComPtr<ID3D11DeviceContext>* out_context,
    Microsoft::WRL::ComPtr<ID3D11Texture2D>* out_texture) {
  if (ForceWarpD3D11ForTest()) {
    return CreateTestD3D11DeviceAndTextureWithDrivers(
        width, height, {D3D_DRIVER_TYPE_WARP}, out_device, out_context,
        out_texture);
  }
  return CreateTestD3D11DeviceAndTextureWithDrivers(
      width, height, {D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP},
      out_device, out_context, out_texture);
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
  EXPECT_FALSE(decision.deferred);
  EXPECT_TRUE(decision.has_encoder_bitrate);
  EXPECT_EQ(decision.encoder_bitrate_bps, 6'000'000u);

  MfH264RuntimeDiagnostics pending = own;
  pending.reconfigure_pending = true;
  const MfH264QualityDecision deferred_pending = EvaluateMfH264QualityDecision(
      pending, mismatched, 1, false);
  EXPECT_FALSE(deferred_pending.accepted);
  EXPECT_TRUE(deferred_pending.deferred);

  // Legacy Intel MUST NOT swallow a steady-state pure bitrate fault (6M vs 4M).
  MfH264RuntimeDiagnostics legacy = own;
  legacy.legacy_intel_in_place = true;
  legacy.effective_max_fps = kLegacyIntelHardwareMftMaxFps;
  const MfH264QualityDecision rejected_legacy_bitrate =
      EvaluateMfH264QualityDecision(legacy, mismatched, 1, false);
  EXPECT_FALSE(rejected_legacy_bitrate.accepted);
  EXPECT_FALSE(rejected_legacy_bitrate.deferred);

  // Legacy Intel DOES defer a mismatch explained by retained dimensions / FPS cap.
  const imcodes::remote_desktop::common::QualitySelection legacy_res_switch{
      "720p120", {1280, 720}, 120, 6'000'000, 6'000'000};
  const MfH264QualityDecision deferred_legacy_switch =
      EvaluateMfH264QualityDecision(legacy, legacy_res_switch, 1, false);
  EXPECT_FALSE(deferred_legacy_switch.accepted);
  EXPECT_TRUE(deferred_legacy_switch.deferred);

  // Bitrate probe lag: encoder holds 8 Mbps reserved while transport probes
  // viewer_preference_.minimum_bitrate_bps = 12 Mbps on the same 900p30 rung.
  MfH264RuntimeDiagnostics probe_own;
  probe_own.initialized = true;
  probe_own.hardware = true;
  probe_own.preset = "900p30";
  probe_own.width = 1600;
  probe_own.height = 900;
  probe_own.fps = 30;
  probe_own.bitrate_bps = 8'000'000;
  probe_own.reserved_bitrate_bps = 8'000'000;
  probe_own.preference_enforce_bitrate_floor = true;
  probe_own.preference_minimum_bitrate_bps = 12'000'000;
  const imcodes::remote_desktop::common::QualitySelection probe_sel{
      "900p30", {1600, 900}, 30, 12'000'000, 12'000'000};
  const MfH264QualityDecision deferred_probe =
      EvaluateMfH264QualityDecision(probe_own, probe_sel, 1, false);
  EXPECT_FALSE(deferred_probe.accepted);
  EXPECT_TRUE(deferred_probe.deferred);

  // Software MFT stepped down to software_max_fps_ = 30 defers a 60 fps request
  // while still rejecting a steady-state pure bitrate fault at 30 fps.
  MfH264RuntimeDiagnostics sw_capped;
  sw_capped.initialized = true;
  sw_capped.hardware = false;
  sw_capped.preset = "1080p30";
  sw_capped.width = 1920;
  sw_capped.height = 1080;
  sw_capped.fps = 30;
  sw_capped.bitrate_bps = 25'000'000;
  sw_capped.effective_max_fps = 30;
  const imcodes::remote_desktop::common::QualitySelection sw_60fps{
      "1080p60", {1920, 1080}, 60, 25'000'000, 25'000'000};
  const MfH264QualityDecision deferred_sw_fps =
      EvaluateMfH264QualityDecision(sw_capped, sw_60fps, 1, false);
  EXPECT_FALSE(deferred_sw_fps.accepted);
  EXPECT_TRUE(deferred_sw_fps.deferred);

  const imcodes::remote_desktop::common::QualitySelection sw_bad_bitrate{
      "1080p30", {1920, 1080}, 30, 10'000'000, 25'000'000};
  const MfH264QualityDecision rejected_sw_bitrate =
      EvaluateMfH264QualityDecision(sw_capped, sw_bad_bitrate, 1, false);
  EXPECT_FALSE(rejected_sw_bitrate.accepted);
  EXPECT_FALSE(rejected_sw_bitrate.deferred);

  // SW bitrate ceiling (50M -> 25M): matches exact pre-cap/post-cap pair ->
  // deferred; misses expected 25M cap (10M) -> rejected.
  MfH264RuntimeDiagnostics sw_br_cap;
  sw_br_cap.initialized = true;
  sw_br_cap.hardware = false;
  sw_br_cap.preset = "1080p30";
  sw_br_cap.width = 1920;
  sw_br_cap.height = 1080;
  sw_br_cap.fps = 30;
  sw_br_cap.bitrate_bps = 25'000'000;
  sw_br_cap.reserved_bitrate_bps = 50'000'000;
  sw_br_cap.effective_max_fps = 60;
  sw_br_cap.has_uncapped_selection = true;
  sw_br_cap.uncapped_preset = "1080p30";
  sw_br_cap.uncapped_width = 1920;
  sw_br_cap.uncapped_height = 1080;
  sw_br_cap.uncapped_fps = 30;
  sw_br_cap.uncapped_bitrate_bps = 50'000'000;
  sw_br_cap.has_expected_capped_selection = true;
  sw_br_cap.expected_capped_preset = "1080p30";
  sw_br_cap.expected_capped_width = 1920;
  sw_br_cap.expected_capped_height = 1080;
  sw_br_cap.expected_capped_fps = 30;
  sw_br_cap.expected_capped_bitrate_bps = 25'000'000;
  const imcodes::remote_desktop::common::QualitySelection sel_50m{
      "1080p30", {1920, 1080}, 30, 50'000'000, 50'000'000};
  const MfH264QualityDecision deferred_sw_br_cap =
      EvaluateMfH264QualityDecision(sw_br_cap, sel_50m, 1, false);
  EXPECT_FALSE(deferred_sw_br_cap.accepted);
  EXPECT_TRUE(deferred_sw_br_cap.deferred);

  MfH264RuntimeDiagnostics sw_br_missed = sw_br_cap;
  sw_br_missed.bitrate_bps = 10'000'000;
  const MfH264QualityDecision rejected_sw_br_missed =
      EvaluateMfH264QualityDecision(sw_br_missed, sel_50m, 1, false);
  EXPECT_FALSE(rejected_sw_br_missed.accepted);
  EXPECT_FALSE(rejected_sw_br_missed.deferred);

  // SW height cap coupled with FPS shift (2160p30 -> 1080p60 at 16 Mbps):
  // exact pair defers; missing the expected 1080p60 rung still rejects.
  MfH264RuntimeDiagnostics sw_coupled;
  sw_coupled.initialized = true;
  sw_coupled.hardware = false;
  sw_coupled.preset = "1080p60";
  sw_coupled.width = 1920;
  sw_coupled.height = 1080;
  sw_coupled.fps = 60;
  sw_coupled.bitrate_bps = 16'000'000;
  sw_coupled.reserved_bitrate_bps = 16'000'000;
  sw_coupled.effective_max_fps = 60;
  sw_coupled.has_uncapped_selection = true;
  sw_coupled.uncapped_preset = "2160p30";
  sw_coupled.uncapped_width = 3840;
  sw_coupled.uncapped_height = 2160;
  sw_coupled.uncapped_fps = 30;
  sw_coupled.uncapped_bitrate_bps = 16'000'000;
  sw_coupled.has_expected_capped_selection = true;
  sw_coupled.expected_capped_preset = "1080p60";
  sw_coupled.expected_capped_width = 1920;
  sw_coupled.expected_capped_height = 1080;
  sw_coupled.expected_capped_fps = 60;
  sw_coupled.expected_capped_bitrate_bps = 16'000'000;
  const imcodes::remote_desktop::common::QualitySelection sel_2160p30{
      "2160p30", {3840, 2160}, 30, 16'000'000, 16'000'000};
  const MfH264QualityDecision deferred_sw_coupled =
      EvaluateMfH264QualityDecision(sw_coupled, sel_2160p30, 1, false);
  EXPECT_FALSE(deferred_sw_coupled.accepted);
  EXPECT_TRUE(deferred_sw_coupled.deferred);

  MfH264RuntimeDiagnostics sw_coupled_missed = sw_coupled;
  sw_coupled_missed.preset = "1080p30";
  sw_coupled_missed.fps = 30;
  const MfH264QualityDecision rejected_sw_coupled_missed =
      EvaluateMfH264QualityDecision(sw_coupled_missed, sel_2160p30, 1, false);
  EXPECT_FALSE(rejected_sw_coupled_missed.accepted);
  EXPECT_FALSE(rejected_sw_coupled_missed.deferred);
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

class UnprotectedStubContext final : public ID3D11DeviceContext {
 public:
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == __uuidof(ID3D11DeviceContext) ||
        riid == __uuidof(ID3D11DeviceChild)) {
      *ppv = static_cast<ID3D11DeviceContext*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
  ULONG STDMETHODCALLTYPE Release() override {
    ULONG n = --refs_;
    if (n == 0) delete this;
    return n;
  }
  void STDMETHODCALLTYPE GetDevice(ID3D11Device** pp) override {
    if (pp) *pp = nullptr;
  }
  HRESULT STDMETHODCALLTYPE GetPrivateData(REFGUID, UINT*, void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetPrivateData(REFGUID, UINT, const void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetPrivateDataInterface(REFGUID, const IUnknown*) override {
    return E_NOTIMPL;
  }
  void STDMETHODCALLTYPE VSSetConstantBuffers(UINT, UINT, ID3D11Buffer* const*) override {}
  void STDMETHODCALLTYPE PSSetShaderResources(UINT, UINT, ID3D11ShaderResourceView* const*) override {}
  void STDMETHODCALLTYPE PSSetShader(ID3D11PixelShader*, ID3D11ClassInstance* const*, UINT) override {}
  void STDMETHODCALLTYPE PSSetSamplers(UINT, UINT, ID3D11SamplerState* const*) override {}
  void STDMETHODCALLTYPE VSSetShader(ID3D11VertexShader*, ID3D11ClassInstance* const*, UINT) override {}
  void STDMETHODCALLTYPE DrawIndexed(UINT, UINT, INT) override {}
  void STDMETHODCALLTYPE Draw(UINT, UINT) override {}
  HRESULT STDMETHODCALLTYPE Map(ID3D11Resource*, UINT, D3D11_MAP, UINT, D3D11_MAPPED_SUBRESOURCE*) override {
    return E_NOTIMPL;
  }
  void STDMETHODCALLTYPE Unmap(ID3D11Resource*, UINT) override {}
  void STDMETHODCALLTYPE PSSetConstantBuffers(UINT, UINT, ID3D11Buffer* const*) override {}
  void STDMETHODCALLTYPE IASetInputLayout(ID3D11InputLayout*) override {}
  void STDMETHODCALLTYPE IASetVertexBuffers(UINT, UINT, ID3D11Buffer* const*, const UINT*, const UINT*) override {}
  void STDMETHODCALLTYPE IASetIndexBuffer(ID3D11Buffer*, DXGI_FORMAT, UINT) override {}
  void STDMETHODCALLTYPE DrawIndexedInstanced(UINT, UINT, UINT, INT, UINT) override {}
  void STDMETHODCALLTYPE DrawInstanced(UINT, UINT, UINT, UINT) override {}
  void STDMETHODCALLTYPE GSSetConstantBuffers(UINT, UINT, ID3D11Buffer* const*) override {}
  void STDMETHODCALLTYPE GSSetShader(ID3D11GeometryShader*, ID3D11ClassInstance* const*, UINT) override {}
  void STDMETHODCALLTYPE IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY) override {}
  void STDMETHODCALLTYPE VSSetShaderResources(UINT, UINT, ID3D11ShaderResourceView* const*) override {}
  void STDMETHODCALLTYPE VSSetSamplers(UINT, UINT, ID3D11SamplerState* const*) override {}
  void STDMETHODCALLTYPE Begin(ID3D11Asynchronous*) override {}
  void STDMETHODCALLTYPE End(ID3D11Asynchronous*) override {}
  HRESULT STDMETHODCALLTYPE GetData(ID3D11Asynchronous*, void*, UINT, UINT) override {
    return E_NOTIMPL;
  }
  void STDMETHODCALLTYPE SetPredication(ID3D11Predicate*, BOOL) override {}
  void STDMETHODCALLTYPE GSSetShaderResources(UINT, UINT, ID3D11ShaderResourceView* const*) override {}
  void STDMETHODCALLTYPE GSSetSamplers(UINT, UINT, ID3D11SamplerState* const*) override {}
  void STDMETHODCALLTYPE OMSetRenderTargets(UINT, ID3D11RenderTargetView* const*, ID3D11DepthStencilView*) override {}
  void STDMETHODCALLTYPE OMSetRenderTargetsAndUnorderedAccessViews(UINT, ID3D11RenderTargetView* const*, ID3D11DepthStencilView*, UINT, UINT, ID3D11UnorderedAccessView* const*, const UINT*) override {}
  void STDMETHODCALLTYPE OMSetBlendState(ID3D11BlendState*, const FLOAT[4], UINT) override {}
  void STDMETHODCALLTYPE OMSetDepthStencilState(ID3D11DepthStencilState*, UINT) override {}
  void STDMETHODCALLTYPE SOSetTargets(UINT, ID3D11Buffer* const*, const UINT*) override {}
  void STDMETHODCALLTYPE DrawAuto() override {}
  void STDMETHODCALLTYPE DrawIndexedInstancedIndirect(ID3D11Buffer*, UINT) override {}
  void STDMETHODCALLTYPE DrawInstancedIndirect(ID3D11Buffer*, UINT) override {}
  void STDMETHODCALLTYPE Dispatch(UINT, UINT, UINT) override {}
  void STDMETHODCALLTYPE DispatchIndirect(ID3D11Buffer*, UINT) override {}
  void STDMETHODCALLTYPE RSSetState(ID3D11RasterizerState*) override {}
  void STDMETHODCALLTYPE RSSetViewports(UINT, const D3D11_VIEWPORT*) override {}
  void STDMETHODCALLTYPE RSSetScissorRects(UINT, const D3D11_RECT*) override {}
  void STDMETHODCALLTYPE CopySubresourceRegion(ID3D11Resource*, UINT, UINT, UINT, UINT, ID3D11Resource*, UINT, const D3D11_BOX*) override {}
  void STDMETHODCALLTYPE CopyResource(ID3D11Resource*, ID3D11Resource*) override {}
  void STDMETHODCALLTYPE UpdateSubresource(ID3D11Resource*, UINT, const D3D11_BOX*, const void*, UINT, UINT) override {}
  void STDMETHODCALLTYPE CopyStructureCount(ID3D11Buffer*, UINT, ID3D11UnorderedAccessView*) override {}
  void STDMETHODCALLTYPE ClearRenderTargetView(ID3D11RenderTargetView*, const FLOAT[4]) override {}
  void STDMETHODCALLTYPE ClearUnorderedAccessViewUint(ID3D11UnorderedAccessView*, const UINT[4]) override {}
  void STDMETHODCALLTYPE ClearUnorderedAccessViewFloat(ID3D11UnorderedAccessView*, const FLOAT[4]) override {}
  void STDMETHODCALLTYPE ClearDepthStencilView(ID3D11DepthStencilView*, UINT, FLOAT, UINT8) override {}
  void STDMETHODCALLTYPE GenerateMips(ID3D11ShaderResourceView*) override {}
  void STDMETHODCALLTYPE SetResourceMinLOD(ID3D11Resource*, FLOAT) override {}
  FLOAT STDMETHODCALLTYPE GetResourceMinLOD(ID3D11Resource*) override { return 0.f; }
  void STDMETHODCALLTYPE ResolveSubresource(ID3D11Resource*, UINT, ID3D11Resource*, UINT, DXGI_FORMAT) override {}
  void STDMETHODCALLTYPE ExecuteCommandList(ID3D11CommandList*, BOOL) override {}
  void STDMETHODCALLTYPE HSSetShaderResources(UINT, UINT, ID3D11ShaderResourceView* const*) override {}
  void STDMETHODCALLTYPE HSSetShader(ID3D11HullShader*, ID3D11ClassInstance* const*, UINT) override {}
  void STDMETHODCALLTYPE HSSetSamplers(UINT, UINT, ID3D11SamplerState* const*) override {}
  void STDMETHODCALLTYPE HSSetConstantBuffers(UINT, UINT, ID3D11Buffer* const*) override {}
  void STDMETHODCALLTYPE DSSetShaderResources(UINT, UINT, ID3D11ShaderResourceView* const*) override {}
  void STDMETHODCALLTYPE DSSetShader(ID3D11DomainShader*, ID3D11ClassInstance* const*, UINT) override {}
  void STDMETHODCALLTYPE DSSetSamplers(UINT, UINT, ID3D11SamplerState* const*) override {}
  void STDMETHODCALLTYPE DSSetConstantBuffers(UINT, UINT, ID3D11Buffer* const*) override {}
  void STDMETHODCALLTYPE CSSetShaderResources(UINT, UINT, ID3D11ShaderResourceView* const*) override {}
  void STDMETHODCALLTYPE CSSetUnorderedAccessViews(UINT, UINT, ID3D11UnorderedAccessView* const*, const UINT*) override {}
  void STDMETHODCALLTYPE CSSetShader(ID3D11ComputeShader*, ID3D11ClassInstance* const*, UINT) override {}
  void STDMETHODCALLTYPE CSSetSamplers(UINT, UINT, ID3D11SamplerState* const*) override {}
  void STDMETHODCALLTYPE CSSetConstantBuffers(UINT, UINT, ID3D11Buffer* const*) override {}
  void STDMETHODCALLTYPE VSGetConstantBuffers(UINT, UINT, ID3D11Buffer**) override {}
  void STDMETHODCALLTYPE PSGetShaderResources(UINT, UINT, ID3D11ShaderResourceView**) override {}
  void STDMETHODCALLTYPE PSGetShader(ID3D11PixelShader**, ID3D11ClassInstance**, UINT*) override {}
  void STDMETHODCALLTYPE PSGetSamplers(UINT, UINT, ID3D11SamplerState**) override {}
  void STDMETHODCALLTYPE VSGetShader(ID3D11VertexShader**, ID3D11ClassInstance**, UINT*) override {}
  void STDMETHODCALLTYPE PSGetConstantBuffers(UINT, UINT, ID3D11Buffer**) override {}
  void STDMETHODCALLTYPE IAGetInputLayout(ID3D11InputLayout**) override {}
  void STDMETHODCALLTYPE IAGetVertexBuffers(UINT, UINT, ID3D11Buffer**, UINT*, UINT*) override {}
  void STDMETHODCALLTYPE IAGetIndexBuffer(ID3D11Buffer**, DXGI_FORMAT*, UINT*) override {}
  void STDMETHODCALLTYPE GSGetConstantBuffers(UINT, UINT, ID3D11Buffer**) override {}
  void STDMETHODCALLTYPE GSGetShader(ID3D11GeometryShader**, ID3D11ClassInstance**, UINT*) override {}
  void STDMETHODCALLTYPE IAGetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY*) override {}
  void STDMETHODCALLTYPE VSGetShaderResources(UINT, UINT, ID3D11ShaderResourceView**) override {}
  void STDMETHODCALLTYPE VSGetSamplers(UINT, UINT, ID3D11SamplerState**) override {}
  void STDMETHODCALLTYPE GetPredication(ID3D11Predicate**, BOOL*) override {}
  void STDMETHODCALLTYPE GSGetShaderResources(UINT, UINT, ID3D11ShaderResourceView**) override {}
  void STDMETHODCALLTYPE GSGetSamplers(UINT, UINT, ID3D11SamplerState**) override {}
  void STDMETHODCALLTYPE OMGetRenderTargets(UINT, ID3D11RenderTargetView**, ID3D11DepthStencilView**) override {}
  void STDMETHODCALLTYPE OMGetRenderTargetsAndUnorderedAccessViews(UINT, ID3D11RenderTargetView**, ID3D11DepthStencilView**, UINT, UINT, ID3D11UnorderedAccessView**) override {}
  void STDMETHODCALLTYPE OMGetBlendState(ID3D11BlendState**, FLOAT[4], UINT*) override {}
  void STDMETHODCALLTYPE OMGetDepthStencilState(ID3D11DepthStencilState**, UINT*) override {}
  void STDMETHODCALLTYPE SOGetTargets(UINT, ID3D11Buffer**) override {}
  void STDMETHODCALLTYPE RSGetState(ID3D11RasterizerState**) override {}
  void STDMETHODCALLTYPE RSGetViewports(UINT*, D3D11_VIEWPORT*) override {}
  void STDMETHODCALLTYPE RSGetScissorRects(UINT*, D3D11_RECT*) override {}
  void STDMETHODCALLTYPE HSGetShaderResources(UINT, UINT, ID3D11ShaderResourceView**) override {}
  void STDMETHODCALLTYPE HSGetShader(ID3D11HullShader**, ID3D11ClassInstance**, UINT*) override {}
  void STDMETHODCALLTYPE HSGetSamplers(UINT, UINT, ID3D11SamplerState**) override {}
  void STDMETHODCALLTYPE HSGetConstantBuffers(UINT, UINT, ID3D11Buffer**) override {}
  void STDMETHODCALLTYPE DSGetShaderResources(UINT, UINT, ID3D11ShaderResourceView**) override {}
  void STDMETHODCALLTYPE DSGetShader(ID3D11DomainShader**, ID3D11ClassInstance**, UINT*) override {}
  void STDMETHODCALLTYPE DSGetSamplers(UINT, UINT, ID3D11SamplerState**) override {}
  void STDMETHODCALLTYPE DSGetConstantBuffers(UINT, UINT, ID3D11Buffer**) override {}
  void STDMETHODCALLTYPE CSGetShaderResources(UINT, UINT, ID3D11ShaderResourceView**) override {}
  void STDMETHODCALLTYPE CSGetUnorderedAccessViews(UINT, UINT, ID3D11UnorderedAccessView**) override {}
  void STDMETHODCALLTYPE CSGetShader(ID3D11ComputeShader**, ID3D11ClassInstance**, UINT*) override {}
  void STDMETHODCALLTYPE CSGetSamplers(UINT, UINT, ID3D11SamplerState**) override {}
  void STDMETHODCALLTYPE CSGetConstantBuffers(UINT, UINT, ID3D11Buffer**) override {}
  void STDMETHODCALLTYPE ClearState() override {}
  void STDMETHODCALLTYPE Flush() override {}
  D3D11_DEVICE_CONTEXT_TYPE STDMETHODCALLTYPE GetType() override {
    return D3D11_DEVICE_CONTEXT_IMMEDIATE;
  }
  UINT STDMETHODCALLTYPE GetContextFlags() override { return 0; }
  HRESULT STDMETHODCALLTYPE FinishCommandList(BOOL, ID3D11CommandList**) override {
    return E_NOTIMPL;
  }

 private:
  std::atomic<ULONG> refs_{1};
};

class UnreadableD3D11Buffer : public D3D11TextureBufferInterface {
 public:
  UnreadableD3D11Buffer(Microsoft::WRL::ComPtr<ID3D11Device> dev,
                        Microsoft::WRL::ComPtr<ID3D11DeviceContext> ctx,
                        Microsoft::WRL::ComPtr<ID3D11Texture2D> tex,
                        int w,
                        int h)
      : dev_(std::move(dev)),
        ctx_(std::move(ctx)),
        tex_(std::move(tex)),
        w_(w),
        h_(h) {}

  Type type() const override { return Type::kNative; }
  std::string storage_representation() const override {
    return std::string(kD3D11TextureBufferStorageTag);
  }
  int width() const override { return w_; }
  int height() const override { return h_; }
  webrtc::scoped_refptr<webrtc::I420BufferInterface> ToI420() override {
    to_i420_calls.fetch_add(1);
    return nullptr;
  }
  ID3D11Device* d3d11_device() const noexcept override { return dev_.Get(); }
  ID3D11DeviceContext* d3d11_context() const noexcept override {
    return ctx_.Get();
  }
  ID3D11Texture2D* d3d11_texture() const noexcept override {
    return tex_.Get();
  }
  int texture_width() const noexcept override { return w_; }
  int texture_height() const noexcept override { return h_; }
  int rotation_degrees() const noexcept override { return 0; }
  std::atomic<int> to_i420_calls{0};

 private:
  Microsoft::WRL::ComPtr<ID3D11Device> dev_;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> ctx_;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> tex_;
  int w_;
  int h_;
};

class MockH264Transform final : public IMFTransform,
                                public IMFMediaEventGenerator,
                                public ICodecAPI,
                                public IMFShutdown {
 public:
  struct Config {
    bool async = false;
    bool d3d11_aware = true;
    HRESULT set_d3d_manager_hr = S_OK;
    HRESULT gpu_process_input_hr = S_OK;
    HRESULT cpu_process_input_hr = S_OK;
    HRESULT next_event_error_hr = S_OK;
    bool emit_me_error_after_first_input = false;
    bool hold_samples = false;
    bool detach_buffer_on_hold = false;
    bool withhold_need_input_once = false;
    bool withhold_need_input_after_init = false;
    bool withhold_have_output = false;
    bool suppress_drain_complete = false;
    bool flood_need_input_events = false;
    bool queue_output_before_drain_complete = false;
    bool queue_event_after_drain_complete = false;
    bool stream_change_on_drain_output = false;
    bool track_codec_api = false;
    bool implement_shutdown = true;
    uint32_t max_frame_height = 0;
    int max_fps = 0;
    uint32_t max_bitrate_bps = 0;
    int width = 640;
    int height = 360;
    int fps = 30;
  };

  explicit MockH264Transform(Config cfg) : cfg_(cfg) {
    MFCreateAttributes(&attributes_, 8);
    if (attributes_) {
      attributes_->SetUINT32(MF_TRANSFORM_ASYNC, cfg_.async ? TRUE : FALSE);
      attributes_->SetUINT32(MF_SA_D3D11_AWARE,
                             cfg_.d3d11_aware ? TRUE : FALSE);
    }
    if (cfg_.async) {
      QueueEventInternal(METransformNeedInput, S_OK);
    }
  }

  void ReleaseHeldResources() {
    held_samples_.clear();
    held_buffers_.clear();
  }

  void GrantNeedInput() { QueueEventInternal(METransformNeedInput, S_OK); }
  void GrantHaveOutput() {
    ++output_ready_;
    QueueEventInternal(METransformHaveOutput, S_OK);
    if (!cfg_.withhold_need_input_after_init) {
      QueueEventInternal(METransformNeedInput, S_OK);
    }
  }
  void QueueDeferredHaveOutputOnInputWait(HRESULT process_output_hr) {
    deferred_process_output_hr_ = process_output_hr;
    deferred_have_output_polls_ = 1;
  }

  int gpu_inputs() const { return gpu_inputs_; }
  int cpu_inputs() const { return cpu_inputs_; }
  const std::vector<DWORD>& cpu_input_byte_lengths() const {
    return cpu_input_byte_lengths_;
  }
  int force_keyframe_calls() const { return force_keyframe_calls_; }
  int process_output_error_count() const { return process_output_error_count_; }
  int set_d3d_manager_calls() const { return set_d3d_manager_calls_; }
  int set_d3d_manager_zero_calls() const { return set_d3d_manager_zero_calls_; }
  bool d3d_manager_bound() const { return d3d_manager_bound_; }
  int shutdown_calls() const { return shutdown_calls_; }
  const std::vector<MFT_MESSAGE_TYPE>& process_messages() const {
    return process_messages_;
  }
  size_t process_messages_at_shutdown() const {
    return process_messages_at_shutdown_;
  }
  ULONG refs_at_shutdown() const { return refs_at_shutdown_; }
  ULONG ref_count() const { return refs_.load(); }
  int flooded_events_returned() const { return flooded_events_returned_; }
  size_t remaining_events_at_shutdown() const {
    return remaining_events_at_shutdown_;
  }
  const std::vector<uint32_t>& set_output_bitrates() const {
    return set_output_bitrates_;
  }
  const std::vector<uint32_t>& mean_bitrate_values() const {
    return mean_bitrate_values_;
  }
  const std::vector<uint32_t>& gop_size_values() const {
    return gop_size_values_;
  }
  bool drained_before_destruction() const { return drained_; }
  size_t held_sample_count() const { return held_samples_.size(); }
  size_t held_buffer_count() const { return held_buffers_.size(); }

  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == __uuidof(IMFTransform)) {
      *ppv = static_cast<IMFTransform*>(this);
      AddRef();
      return S_OK;
    }
    if (riid == __uuidof(IMFMediaEventGenerator) && cfg_.async) {
      *ppv = static_cast<IMFMediaEventGenerator*>(this);
      AddRef();
      return S_OK;
    }
    if (riid == __uuidof(ICodecAPI) && cfg_.track_codec_api) {
      *ppv = static_cast<ICodecAPI*>(this);
      AddRef();
      return S_OK;
    }
    if (riid == __uuidof(IMFShutdown) && cfg_.implement_shutdown) {
      *ppv = static_cast<IMFShutdown*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
  ULONG STDMETHODCALLTYPE Release() override {
    ULONG n = --refs_;
    if (n == 0) delete this;
    return n;
  }

  HRESULT STDMETHODCALLTYPE GetStreamLimits(DWORD*, DWORD*, DWORD*, DWORD*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetStreamCount(DWORD* in_c, DWORD* out_c) override {
    if (in_c) *in_c = 1;
    if (out_c) *out_c = 1;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetStreamIDs(DWORD, DWORD*, DWORD, DWORD*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetInputStreamInfo(DWORD, MFT_INPUT_STREAM_INFO* info) override {
    if (!info) return E_POINTER;
    *info = {};
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetOutputStreamInfo(DWORD, MFT_OUTPUT_STREAM_INFO* info) override {
    if (!info) return E_POINTER;
    *info = {};
    info->cbSize = 1024;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetAttributes(IMFAttributes** attrs) override {
    if (!attrs) return E_POINTER;
    return attributes_.CopyTo(attrs);
  }
  HRESULT STDMETHODCALLTYPE GetInputStreamAttributes(DWORD, IMFAttributes**) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetOutputStreamAttributes(DWORD, IMFAttributes**) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE DeleteInputStream(DWORD) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE AddInputStreams(DWORD, DWORD*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetInputAvailableType(DWORD, DWORD idx, IMFMediaType** type) override {
    if (!type) return E_POINTER;
    if (idx > 0) return MF_E_NO_MORE_TYPES;
    Microsoft::WRL::ComPtr<IMFMediaType> mt;
    if (FAILED(MFCreateMediaType(&mt)) ||
        FAILED(mt->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video)) ||
        FAILED(mt->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12)) ||
        FAILED(MFSetAttributeSize(mt.Get(), MF_MT_FRAME_SIZE, cfg_.width, cfg_.height)) ||
        FAILED(MFSetAttributeRatio(mt.Get(), MF_MT_FRAME_RATE, cfg_.fps, 1)) ||
        FAILED(MFSetAttributeRatio(mt.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1))) {
      return E_FAIL;
    }
    *type = mt.Detach();
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetOutputAvailableType(DWORD, DWORD idx, IMFMediaType** type) override {
    if (!type) return E_POINTER;
    if (idx > 0) return MF_E_NO_MORE_TYPES;
    Microsoft::WRL::ComPtr<IMFMediaType> mt;
    if (FAILED(MFCreateMediaType(&mt)) ||
        FAILED(mt->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video)) ||
        FAILED(mt->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264))) {
      return E_FAIL;
    }
    *type = mt.Detach();
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE SetInputType(DWORD, IMFMediaType* type, DWORD) override {
    if (type) {
      if (cfg_.max_frame_height > 0) {
        UINT32 w = 0;
        UINT32 h = 0;
        if (SUCCEEDED(MFGetAttributeSize(type, MF_MT_FRAME_SIZE, &w, &h)) &&
            h > cfg_.max_frame_height) {
          return MF_E_INVALIDTYPE;
        }
      }
      if (cfg_.max_fps > 0) {
        UINT32 num = 0;
        UINT32 den = 0;
        if (SUCCEEDED(MFGetAttributeRatio(type, MF_MT_FRAME_RATE, &num, &den)) &&
            den > 0 &&
            static_cast<uint64_t>(num) >
                static_cast<uint64_t>(cfg_.max_fps) * den) {
          return MF_E_INVALIDTYPE;
        }
      }
    }
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE SetOutputType(DWORD, IMFMediaType* type, DWORD) override {
    if (type) {
      if (cfg_.max_frame_height > 0) {
        UINT32 w = 0;
        UINT32 h = 0;
        if (SUCCEEDED(MFGetAttributeSize(type, MF_MT_FRAME_SIZE, &w, &h)) &&
            h > cfg_.max_frame_height) {
          return MF_E_INVALIDTYPE;
        }
      }
      if (cfg_.max_fps > 0) {
        UINT32 num = 0;
        UINT32 den = 0;
        if (SUCCEEDED(MFGetAttributeRatio(type, MF_MT_FRAME_RATE, &num, &den)) &&
            den > 0 &&
            static_cast<uint64_t>(num) >
                static_cast<uint64_t>(cfg_.max_fps) * den) {
          return MF_E_INVALIDTYPE;
        }
      }
      UINT32 avg_bitrate = 0;
      if (SUCCEEDED(type->GetUINT32(MF_MT_AVG_BITRATE, &avg_bitrate))) {
        set_output_bitrates_.push_back(avg_bitrate);
        if (cfg_.max_bitrate_bps > 0 && avg_bitrate > cfg_.max_bitrate_bps) {
          return MF_E_INVALIDTYPE;
        }
      }
    }
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetInputCurrentType(DWORD, IMFMediaType**) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetOutputCurrentType(DWORD, IMFMediaType**) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetInputStatus(DWORD, DWORD* f) override {
    if (f) *f = MFT_INPUT_STATUS_ACCEPT_DATA;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetOutputStatus(DWORD* f) override {
    if (f) *f = output_ready_ > 0 ? MFT_OUTPUT_STATUS_SAMPLE_READY : 0;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE SetOutputBounds(LONGLONG, LONGLONG) override {
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE ProcessEvent(DWORD, IMFMediaEvent*) override {
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE ProcessMessage(MFT_MESSAGE_TYPE msg, ULONG_PTR param) override {
    process_messages_.push_back(msg);
    if (msg == MFT_MESSAGE_SET_D3D_MANAGER) {
      if (param == 0) {
        ++set_d3d_manager_zero_calls_;
        d3d_manager_bound_ = false;
        return S_OK;
      }
      ++set_d3d_manager_calls_;
      if (SUCCEEDED(cfg_.set_d3d_manager_hr)) {
        d3d_manager_bound_ = true;
      }
      return cfg_.set_d3d_manager_hr;
    }
    if (msg == MFT_MESSAGE_COMMAND_DRAIN) {
      drained_ = true;
      if (cfg_.queue_output_before_drain_complete ||
          cfg_.stream_change_on_drain_output) {
        if (cfg_.async) {
          QueueEventInternal(METransformHaveOutput, S_OK);
        } else {
          ++output_ready_;
        }
        if (cfg_.queue_output_before_drain_complete) {
          ++output_ready_;
        }
      }
      if (cfg_.async && !cfg_.suppress_drain_complete) {
        QueueEventInternal(METransformDrainComplete, S_OK);
      }
      if (cfg_.async && cfg_.queue_event_after_drain_complete) {
        QueueEventInternal(METransformNeedInput, S_OK);
      }
    }
    if (msg == MFT_MESSAGE_NOTIFY_START_OF_STREAM && cfg_.async &&
        events_.empty()) {
      QueueEventInternal(METransformNeedInput, S_OK);
    }
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE ProcessInput(DWORD, IMFSample* sample, DWORD) override {
    if (!sample) return E_POINTER;
    Microsoft::WRL::ComPtr<IMFMediaBuffer> buf;
    bool is_dxgi = false;
    if (SUCCEEDED(sample->GetBufferByIndex(0, &buf)) && buf) {
      Microsoft::WRL::ComPtr<IMFDXGIBuffer> dxgi_buf;
      is_dxgi = SUCCEEDED(buf.As(&dxgi_buf)) && dxgi_buf;
    }
    if (is_dxgi) {
      ++gpu_inputs_;
      if (FAILED(cfg_.gpu_process_input_hr)) return cfg_.gpu_process_input_hr;
    } else {
      ++cpu_inputs_;
      DWORD len = 0;
      if (buf && SUCCEEDED(buf->GetCurrentLength(&len))) {
        cpu_input_byte_lengths_.push_back(len);
      }
      if (FAILED(cfg_.cpu_process_input_hr)) return cfg_.cpu_process_input_hr;
    }
    if (cfg_.hold_samples) {
      if (cfg_.detach_buffer_on_hold && buf) {
        held_buffers_.push_back(buf);
      } else {
        held_samples_.push_back(sample);
      }
    }
    if (cfg_.emit_me_error_after_first_input && !emitted_error_) {
      emitted_error_ = true;
      QueueEventInternal(MEError, cfg_.next_event_error_hr);
      return S_OK;
    }
    if (!cfg_.withhold_have_output) {
      ++output_ready_;
    }
    if (cfg_.async) {
      if (!cfg_.withhold_have_output) {
        QueueEventInternal(METransformHaveOutput, S_OK);
      }
      if (cfg_.withhold_need_input_after_init) {
        // Leave async_input_requests_ empty after initial stream start grant.
      } else if (cfg_.withhold_need_input_once && !withheld_need_input_) {
        withheld_need_input_ = true;
      } else {
        QueueEventInternal(METransformNeedInput, S_OK);
      }
    }
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE ProcessOutput(DWORD, DWORD, MFT_OUTPUT_DATA_BUFFER* out, DWORD* status) override {
    if (status) *status = 0;
    if (drained_ && cfg_.stream_change_on_drain_output) {
      return MF_E_TRANSFORM_STREAM_CHANGE;
    }
    if (FAILED(deferred_process_output_hr_)) {
      const HRESULT hr = deferred_process_output_hr_;
      deferred_process_output_hr_ = S_OK;
      ++process_output_error_count_;
      return hr;
    }
    if (output_ready_ <= 0 || !out || !out->pSample) {
      return MF_E_TRANSFORM_NEED_MORE_INPUT;
    }
    --output_ready_;
    Microsoft::WRL::ComPtr<IMFMediaBuffer> buf;
    if (FAILED(out->pSample->GetBufferByIndex(0, &buf)) || !buf) {
      return E_FAIL;
    }
    BYTE* dst = nullptr;
    DWORD max_len = 0;
    if (FAILED(buf->Lock(&dst, &max_len, nullptr)) || !dst || max_len < 6) {
      return E_FAIL;
    }
    static constexpr BYTE kAnnexBIdr[] = {0x00, 0x00, 0x00, 0x01, 0x65, 0x88};
    std::memcpy(dst, kAnnexBIdr, sizeof(kAnnexBIdr));
    buf->Unlock();
    buf->SetCurrentLength(sizeof(kAnnexBIdr));
    out->pSample->SetUINT32(MFSampleExtension_CleanPoint, TRUE);
    return S_OK;
  }

  HRESULT STDMETHODCALLTYPE GetEvent(DWORD, IMFMediaEvent** ev) override {
    if (!ev) return E_POINTER;
    if (events_.empty()) {
      if (drained_ && cfg_.flood_need_input_events) {
        ++flooded_events_returned_;
        Microsoft::WRL::ComPtr<IMFMediaEvent> flooded;
        if (SUCCEEDED(MFCreateMediaEvent(METransformNeedInput, GUID_NULL, S_OK,
                                         nullptr, &flooded)) &&
            flooded) {
          *ev = flooded.Detach();
          return S_OK;
        }
      }
      if (deferred_have_output_polls_ > 0 &&
          --deferred_have_output_polls_ == 0) {
        QueueEventInternal(METransformHaveOutput, S_OK);
      }
      return MF_E_NO_EVENTS_AVAILABLE;
    }
    *ev = events_.front().Detach();
    events_.pop_front();
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE BeginGetEvent(IMFAsyncCallback*, IUnknown*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE EndGetEvent(IMFAsyncResult*, IMFMediaEvent**) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE QueueEvent(MediaEventType met, REFGUID, HRESULT hr_s, const PROPVARIANT*) override {
    QueueEventInternal(met, hr_s);
    return S_OK;
  }

  // ICodecAPI
  HRESULT STDMETHODCALLTYPE IsSupported(const GUID*) override {
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE IsModifiable(const GUID*) override {
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetParameterRange(const GUID*, VARIANT*, VARIANT*, VARIANT*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetParameterValues(const GUID*, VARIANT**, ULONG*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetDefaultValue(const GUID*, VARIANT*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetValue(const GUID*, VARIANT*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetValue(const GUID* api, VARIANT* value) override {
    if (api && *api == CODECAPI_AVEncVideoForceKeyFrame) {
      ++force_keyframe_calls_;
      return S_OK;
    }
    if (api && *api == CODECAPI_AVEncCommonMeanBitRate && value &&
        (value->vt == VT_UI4 || value->vt == VT_I4)) {
      mean_bitrate_values_.push_back(static_cast<uint32_t>(value->ulVal));
      return S_OK;
    }
    if (api && *api == CODECAPI_AVEncMPVGOPSize && value &&
        (value->vt == VT_UI4 || value->vt == VT_I4)) {
      gop_size_values_.push_back(static_cast<uint32_t>(value->ulVal));
      return S_OK;
    }
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE RegisterForEvent(const GUID*, LONG_PTR) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE UnregisterForEvent(const GUID*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetAllDefaults() override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE SetValueWithNotify(const GUID*, VARIANT*, GUID**, ULONG*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetAllDefaultsWithNotify(GUID**, ULONG*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetAllSettings(IStream*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetAllSettings(IStream*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetAllSettingsWithNotify(IStream*, GUID**, ULONG*) override {
    return E_NOTIMPL;
  }

  // IMFShutdown
  HRESULT STDMETHODCALLTYPE Shutdown() override {
    ++shutdown_calls_;
    process_messages_at_shutdown_ = process_messages_.size();
    remaining_events_at_shutdown_ = events_.size();
    refs_at_shutdown_ = refs_.load();
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetShutdownStatus(MFSHUTDOWN_STATUS* status) override {
    if (!status) return E_POINTER;
    *status =
        shutdown_calls_ > 0 ? MFSHUTDOWN_COMPLETED : MFSHUTDOWN_INITIATED;
    return S_OK;
  }

 private:
  void QueueEventInternal(MediaEventType met, HRESULT status) {
    Microsoft::WRL::ComPtr<IMFMediaEvent> ev;
    if (SUCCEEDED(MFCreateMediaEvent(met, GUID_NULL, status, nullptr, &ev)) &&
        ev) {
      events_.push_back(std::move(ev));
    }
  }

  Config cfg_;
  Microsoft::WRL::ComPtr<IMFAttributes> attributes_;
  std::deque<Microsoft::WRL::ComPtr<IMFMediaEvent>> events_;
  std::vector<Microsoft::WRL::ComPtr<IMFSample>> held_samples_;
  std::vector<Microsoft::WRL::ComPtr<IMFMediaBuffer>> held_buffers_;
  int output_ready_ = 0;
  int gpu_inputs_ = 0;
  int cpu_inputs_ = 0;
  std::vector<DWORD> cpu_input_byte_lengths_;
  std::vector<uint32_t> set_output_bitrates_;
  std::vector<uint32_t> mean_bitrate_values_;
  std::vector<uint32_t> gop_size_values_;
  int force_keyframe_calls_ = 0;
  int set_d3d_manager_calls_ = 0;
  int set_d3d_manager_zero_calls_ = 0;
  int shutdown_calls_ = 0;
  bool d3d_manager_bound_ = false;
  std::vector<MFT_MESSAGE_TYPE> process_messages_;
  size_t process_messages_at_shutdown_ = 0;
  size_t remaining_events_at_shutdown_ = 0;
  ULONG refs_at_shutdown_ = 0;
  int flooded_events_returned_ = 0;
  int deferred_have_output_polls_ = 0;
  int process_output_error_count_ = 0;
  HRESULT deferred_process_output_hr_ = S_OK;
  bool drained_ = false;
  bool emitted_error_ = false;
  bool withheld_need_input_ = false;
  std::atomic<ULONG> refs_{1};
};

webrtc::VideoCodec MakeTestH264Codec(int width, int height) {
  webrtc::VideoCodec codec{};
  codec.codecType = webrtc::kVideoCodecH264;
  codec.width = width;
  codec.height = height;
  codec.startBitrate = 2500;
  codec.minBitrate = 350;
  codec.maxBitrate = 8000;
  codec.maxFramerate = 30;
  codec.numberOfSimulcastStreams = 1;
  codec.mode = webrtc::VideoCodecMode::kScreensharing;
  codec.active = true;
  return codec;
}

TEST_F(MfH264EncoderTest,
       RejectsUnprotectedContextWithoutDisqualifyingHardware) {
  Microsoft::WRL::ComPtr<ID3D11Device> device;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> ctx;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> tex;
  if (!CreateTestD3D11DeviceAndTexture(640, 360, &device, &ctx, &tex)) {
    GTEST_SKIP() << "no D3D11 device available";
  }

  Microsoft::WRL::ComPtr<ID3D11DeviceContext> unprotected_ctx;
  unprotected_ctx.Attach(new UnprotectedStubContext());
  EXPECT_FALSE(EnsureD3D11MultithreadProtected(unprotected_ctx.Get()));

  // Valid pixel backing via real ctx for lazy fallback, while D3D11 context
  // reported on buffer refuses ID3D11Multithread.
  class SplitCtxBuffer : public D3D11TextureBufferInterface {
   public:
    SplitCtxBuffer(Microsoft::WRL::ComPtr<ID3D11Device> d,
                   Microsoft::WRL::ComPtr<ID3D11DeviceContext> unprot,
                   Microsoft::WRL::ComPtr<ID3D11DeviceContext> real_c,
                   Microsoft::WRL::ComPtr<ID3D11Texture2D> t)
        : d_(std::move(d)),
          unprot_(std::move(unprot)),
          real_(std::move(real_c)),
          t_(std::move(t)) {}
    Type type() const override { return Type::kNative; }
    std::string storage_representation() const override {
      return std::string(kD3D11TextureBufferStorageTag);
    }
    int width() const override { return 640; }
    int height() const override { return 360; }
    webrtc::scoped_refptr<webrtc::I420BufferInterface> ToI420() override {
      to_i420_calls.fetch_add(1);
      auto b = webrtc::I420Buffer::Create(640, 360);
      if (b) webrtc::I420Buffer::SetBlack(b.get());
      return b;
    }
    ID3D11Device* d3d11_device() const noexcept override { return d_.Get(); }
    ID3D11DeviceContext* d3d11_context() const noexcept override {
      return unprot_.Get();
    }
    ID3D11Texture2D* d3d11_texture() const noexcept override {
      return t_.Get();
    }
    int texture_width() const noexcept override { return 640; }
    int texture_height() const noexcept override { return 360; }
    int rotation_degrees() const noexcept override { return 0; }
    std::atomic<int> to_i420_calls{0};
    Microsoft::WRL::ComPtr<ID3D11Device> d_;
    Microsoft::WRL::ComPtr<ID3D11DeviceContext> unprot_;
    Microsoft::WRL::ComPtr<ID3D11DeviceContext> real_;
    Microsoft::WRL::ComPtr<ID3D11Texture2D> t_;
  };

  auto buf = webrtc::make_ref_counted<SplitCtxBuffer>(device, unprotected_ctx,
                                                      ctx, tex);
  MockH264Transform::Config mft_cfg{};
  mft_cfg.d3d11_aware = true;
  Microsoft::WRL::ComPtr<MockH264Transform> mock_mft;
  mock_mft.Attach(new MockH264Transform(mft_cfg));
  auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
  hooks->activate_transform = [mock_mft](bool, Microsoft::WRL::ComPtr<IMFTransform>* out) {
    *out = mock_mft;
    return true;
  };

  const bool hw_allowed_before = MfH264Encoder::IsHardwareEncoderAllowedForProcess();
  MfH264Encoder encoder(true, "unprotected-ctx-encoder");
  encoder.SetTestHooksForTest(hooks);
  RecordingCallback cb;
  webrtc::VideoCodec codec = MakeTestH264Codec(640, 360);
  ASSERT_EQ(encoder.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(encoder.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);

  webrtc::VideoFrame frame = webrtc::VideoFrame::Builder()
                                 .set_video_frame_buffer(buf)
                                 .set_timestamp_us(50'000)
                                 .set_rtp_timestamp(4500)
                                 .build();
  ASSERT_EQ(encoder.Encode(frame, nullptr), WEBRTC_VIDEO_CODEC_OK);
  const MfH264RuntimeDiagnostics diag = encoder.GetRuntimeDiagnostics();
  EXPECT_FALSE(diag.d3d11_zero_copy_active);
  EXPECT_EQ(diag.d3d11_zero_copy_frames, 0u);
  EXPECT_EQ(diag.cpu_fallback_frames, 1u);
  EXPECT_EQ(buf->to_i420_calls.load(), 1);
  EXPECT_EQ(mock_mft->gpu_inputs(), 0);
  EXPECT_EQ(mock_mft->cpu_inputs(), 1);
  EXPECT_TRUE(diag.hardware);
  EXPECT_FALSE(encoder.hardware_disqualified());
  EXPECT_EQ(MfH264Encoder::IsHardwareEncoderAllowedForProcess(),
            hw_allowed_before);
  EXPECT_GT(cb.frames.load(), 0);
  EXPECT_EQ(encoder.Release(), WEBRTC_VIDEO_CODEC_OK);
}

TEST_F(MfH264EncoderTest, ConcurrentTwoThreadSharedD3D11TextureEncode) {
  Microsoft::WRL::ComPtr<ID3D11Device> device;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> ctx;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> tex;
  if (!CreateTestD3D11DeviceAndTexture(640, 360, &device, &ctx, &tex)) {
    GTEST_SKIP() << "no D3D11 device available";
  }
  ASSERT_TRUE(EnsureD3D11MultithreadProtected(ctx.Get()));
  auto shared_buf = webrtc::make_ref_counted<TestD3D11TextureBuffer>(
      device, ctx, tex, 640, 360, 0);

  MfH264Encoder enc_a(true, "concurrent-a");
  MfH264Encoder enc_b(true, "concurrent-b");
  RecordingCallback cb_a;
  RecordingCallback cb_b;
  webrtc::VideoCodec codec = MakeTestH264Codec(640, 360);
  ASSERT_EQ(enc_a.RegisterEncodeCompleteCallback(&cb_a),
            WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(enc_b.RegisterEncodeCompleteCallback(&cb_b),
            WEBRTC_VIDEO_CODEC_OK);
  const webrtc::VideoEncoder::Settings settings(
      webrtc::VideoEncoder::Capabilities(false), 2, 1200);
  ASSERT_EQ(enc_a.InitEncode(&codec, settings), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(enc_b.InitEncode(&codec, settings), WEBRTC_VIDEO_CODEC_OK);

  std::atomic<bool> go{false};
  auto worker = [&](MfH264Encoder* enc) {
    while (!go.load(std::memory_order_acquire)) {
      std::this_thread::yield();
    }
    for (int i = 0; i < 12; ++i) {
      const int64_t ts_us = static_cast<int64_t>(i + 1) * 50'000;
      webrtc::VideoFrame frame = webrtc::VideoFrame::Builder()
                                     .set_video_frame_buffer(shared_buf)
                                     .set_timestamp_us(ts_us)
                                     .set_rtp_timestamp(static_cast<uint32_t>(ts_us / 1000 * 90))
                                     .build();
      EXPECT_EQ(enc->Encode(frame, nullptr), WEBRTC_VIDEO_CODEC_OK);
    }
  };
  std::thread t1(worker, &enc_a);
  std::thread t2(worker, &enc_b);
  go.store(true, std::memory_order_release);
  t1.join();
  t2.join();

  EXPECT_GT(cb_a.frames.load(), 0);
  EXPECT_GT(cb_b.frames.load(), 0);
  EXPECT_EQ(enc_a.Release(), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(enc_b.Release(), WEBRTC_VIDEO_CODEC_OK);
}

TEST_F(MfH264EncoderTest,
       Nv12LeaseAttachFailureDoesNotSubmitOrLeakSlotAndAsyncHoldRespectsLease) {
  Microsoft::WRL::ComPtr<ID3D11Device> device;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> ctx;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> tex;
  if (!CreateTestD3D11DeviceAndTexture(640, 360, &device, &ctx, &tex)) {
    GTEST_SKIP() << "no D3D11 device available";
  }
  auto buf = webrtc::make_ref_counted<TestD3D11TextureBuffer>(
      device, ctx, tex, 640, 360, 0);

  // 1. Failing SetUnknown must abort GPU submission cleanly, release NV12 slot
  // immediately, and fall back to CPU I420 encode.
  MockH264Transform::Config fail_cfg{};
  Microsoft::WRL::ComPtr<MockH264Transform> mft_fail;
  mft_fail.Attach(new MockH264Transform(fail_cfg));
  auto fail_hooks = std::make_shared<MfH264Encoder::TestHooks>();
  fail_hooks->allow_d3d11_video_processor_stub_for_test = true;
  fail_hooks->activate_transform =
      [mft_fail](bool, Microsoft::WRL::ComPtr<IMFTransform>* out) {
        *out = mft_fail;
        return true;
      };
  fail_hooks->attach_lease = [](IMFSample*, IMFMediaBuffer*, IUnknown*) {
    return E_FAIL;
  };
  MfH264Encoder enc_fail(true, "lease-fail");
  enc_fail.SetTestHooksForTest(fail_hooks);
  RecordingCallback cb_fail;
  webrtc::VideoCodec codec = MakeTestH264Codec(640, 360);
  ASSERT_EQ(enc_fail.RegisterEncodeCompleteCallback(&cb_fail),
            WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(enc_fail.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);
  webrtc::VideoFrame f1 = webrtc::VideoFrame::Builder()
                              .set_video_frame_buffer(buf)
                              .set_timestamp_us(50'000)
                              .set_rtp_timestamp(4500)
                              .build();
  ASSERT_EQ(enc_fail.Encode(f1, nullptr), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(mft_fail->gpu_inputs(), 0);
  EXPECT_EQ(mft_fail->cpu_inputs(), 1);
  EXPECT_EQ(enc_fail.Nv12PoolInUseCountForTest(), 0u);
  EXPECT_GT(cb_fail.frames.load(), 0);
  EXPECT_EQ(enc_fail.Release(), WEBRTC_VIDEO_CODEC_OK);

  // 2. Async MFT detaching IMFMediaBuffer & dropping IMFSample keeps NV12 slot
  // leased across subsequent frames until the detached buffer is released;
  // exceeding Nv12GpuPool::kMaxSlots falls back safely to CPU without growing pool.
  MockH264Transform::Config hold_cfg{};
  hold_cfg.async = true;
  hold_cfg.hold_samples = true;
  hold_cfg.detach_buffer_on_hold = true;
  Microsoft::WRL::ComPtr<MockH264Transform> mft_hold;
  mft_hold.Attach(new MockH264Transform(hold_cfg));
  auto hold_hooks = std::make_shared<MfH264Encoder::TestHooks>();
  hold_hooks->allow_d3d11_video_processor_stub_for_test = true;
  hold_hooks->activate_transform =
      [mft_hold](bool, Microsoft::WRL::ComPtr<IMFTransform>* out) {
        *out = mft_hold;
        return true;
      };
  MfH264Encoder enc_hold(true, "lease-hold");
  enc_hold.SetTestHooksForTest(hold_hooks);
  RecordingCallback cb_hold;
  ASSERT_EQ(enc_hold.RegisterEncodeCompleteCallback(&cb_hold),
            WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(enc_hold.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);

  const size_t cap = enc_hold.Nv12PoolCapacityForTest();
  for (size_t i = 0; i < cap + 2; ++i) {
    webrtc::VideoFrame fi =
        webrtc::VideoFrame::Builder()
            .set_video_frame_buffer(buf)
            .set_timestamp_us(static_cast<int64_t>(i + 1) * 50'000)
            .set_rtp_timestamp(static_cast<uint32_t>(i + 1) * 4500)
            .build();
    ASSERT_EQ(enc_hold.Encode(fi, nullptr), WEBRTC_VIDEO_CODEC_OK);
  }
  EXPECT_EQ(mft_hold->gpu_inputs(), static_cast<int>(cap));
  EXPECT_EQ(mft_hold->cpu_inputs(), 2);
  EXPECT_EQ(enc_hold.Nv12PoolInUseCountForTest(), cap);

  mft_hold->ReleaseHeldResources();
  EXPECT_EQ(enc_hold.Nv12PoolInUseCountForTest(), 0u);
  EXPECT_EQ(enc_hold.Release(), WEBRTC_VIDEO_CODEC_OK);
}

TEST_F(MfH264EncoderTest,
       FallsBackToSoftwareWhenHardwareReactivationFailsAfterD3D11BindError) {
  Microsoft::WRL::ComPtr<ID3D11Device> device;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> ctx;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> tex;
  if (!CreateTestD3D11DeviceAndTexture(640, 360, &device, &ctx, &tex)) {
    GTEST_SKIP() << "no D3D11 device available";
  }
  auto native_buf = webrtc::make_ref_counted<TestD3D11TextureBuffer>(
      device, ctx, tex, 640, 360, 0);

  MockH264Transform::Config hw_cfg{};
  hw_cfg.set_d3d_manager_hr = E_FAIL;
  Microsoft::WRL::ComPtr<MockH264Transform> hw_mft_initial;
  hw_mft_initial.Attach(new MockH264Transform(hw_cfg));
  Microsoft::WRL::ComPtr<MockH264Transform> hw_mft_rebind;
  hw_mft_rebind.Attach(new MockH264Transform(hw_cfg));

  MockH264Transform::Config sw_cfg{};
  sw_cfg.d3d11_aware = false;
  Microsoft::WRL::ComPtr<MockH264Transform> sw_mft;
  sw_mft.Attach(new MockH264Transform(sw_cfg));

  int hw_activations = 0;
  auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
  hooks->allow_d3d11_video_processor_stub_for_test = true;
  hooks->activate_transform =
      [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
        if (hardware) {
          ++hw_activations;
          if (hw_activations == 1) {
            *out = hw_mft_initial;
            return true;
          }
          if (hw_activations == 2) {
            *out = hw_mft_rebind;
            return true;
          }
          // Third HW activation (RebindHardwareWithoutD3D11Locked) fails!
          return false;
        }
        *out = sw_mft;
        return true;
      };

  const bool hw_allowed_before = MfH264Encoder::IsHardwareEncoderAllowedForProcess();
  MfH264Encoder encoder(true, "hw-rebind-fails-to-sw");
  encoder.SetTestHooksForTest(hooks);
  RecordingCallback cb;
  webrtc::VideoCodec codec = MakeTestH264Codec(640, 360);
  ASSERT_EQ(encoder.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(encoder.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);

  // Native frame triggers D3D11 bind rejection + failed HW re-activation ->
  // must activate software MFT rather than leaving transform_ null.
  webrtc::VideoFrame native_frame = webrtc::VideoFrame::Builder()
                                        .set_video_frame_buffer(native_buf)
                                        .set_timestamp_us(50'000)
                                        .set_rtp_timestamp(4500)
                                        .build();
  ASSERT_EQ(encoder.Encode(native_frame, nullptr), WEBRTC_VIDEO_CODEC_OK);
  const MfH264RuntimeDiagnostics diag = encoder.GetRuntimeDiagnostics();
  EXPECT_TRUE(diag.initialized);
  EXPECT_FALSE(diag.hardware);
  EXPECT_GT(sw_mft->cpu_inputs(), 0);
  EXPECT_GT(cb.frames.load(), 0);
  EXPECT_FALSE(encoder.hardware_disqualified());
  EXPECT_EQ(MfH264Encoder::IsHardwareEncoderAllowedForProcess(),
            hw_allowed_before);

  // Subsequent pure I420 frame continues encoding via the live software MFT.
  auto i420 = webrtc::I420Buffer::Create(640, 360);
  webrtc::I420Buffer::SetBlack(i420.get());
  webrtc::VideoFrame cpu_frame = webrtc::VideoFrame::Builder()
                                     .set_video_frame_buffer(i420)
                                     .set_timestamp_us(100'000)
                                     .set_rtp_timestamp(9000)
                                     .build();
  ASSERT_EQ(encoder.Encode(cpu_frame, nullptr), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_GE(cb.frames.load(), 2);
  EXPECT_EQ(encoder.Release(), WEBRTC_VIDEO_CODEC_OK);
}

TEST_F(MfH264EncoderTest,
       DeviceRemovedAndPostGpuErrorsRecoverWithoutGlobalBlacklist) {
  Microsoft::WRL::ComPtr<ID3D11Device> device;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> ctx;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> tex;
  if (!CreateTestD3D11DeviceAndTexture(640, 360, &device, &ctx, &tex)) {
    GTEST_SKIP() << "no D3D11 device available";
  }

  // Subcase A: GPU ProcessInput returns DXGI_ERROR_DEVICE_REMOVED AND ToI420()
  // returns nullptr (unreadable GPU texture) -> drops unreadable frame cleanly,
  // rebinds CPU-mode HW MFT without blacklisting HW, next healthy I420 encodes.
  {
    auto unreadable = webrtc::make_ref_counted<UnreadableD3D11Buffer>(
        device, ctx, tex, 640, 360);
    MockH264Transform::Config init_cfg{};
    Microsoft::WRL::ComPtr<MockH264Transform> mft_init;
    mft_init.Attach(new MockH264Transform(init_cfg));
    MockH264Transform::Config devlost_cfg{};
    devlost_cfg.gpu_process_input_hr = DXGI_ERROR_DEVICE_REMOVED;
    Microsoft::WRL::ComPtr<MockH264Transform> mft_d3d;
    mft_d3d.Attach(new MockH264Transform(devlost_cfg));
    MockH264Transform::Config healthy_cfg{};
    healthy_cfg.d3d11_aware = false;
    Microsoft::WRL::ComPtr<MockH264Transform> mft_cpu_hw;
    mft_cpu_hw.Attach(new MockH264Transform(healthy_cfg));

    int act = 0;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->allow_d3d11_video_processor_stub_for_test = true;
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) return false;
          ++act;
          *out = act == 1 ? mft_init : (act == 2 ? mft_d3d : mft_cpu_hw);
          return true;
        };

    const bool hw_allowed_before =
        MfH264Encoder::IsHardwareEncoderAllowedForProcess();
    MfH264Encoder enc(true, "dev-removed-unreadable");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    webrtc::VideoCodec codec = MakeTestH264Codec(640, 360);
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);

    webrtc::VideoFrame lost_frame = webrtc::VideoFrame::Builder()
                                        .set_video_frame_buffer(unreadable)
                                        .set_timestamp_us(50'000)
                                        .set_rtp_timestamp(4500)
                                        .build();
    EXPECT_EQ(enc.Encode(lost_frame, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);
    EXPECT_FALSE(enc.hardware_disqualified());
    EXPECT_EQ(MfH264Encoder::IsHardwareEncoderAllowedForProcess(),
              hw_allowed_before);

    auto healthy_i420 = webrtc::I420Buffer::Create(640, 360);
    webrtc::I420Buffer::SetBlack(healthy_i420.get());
    webrtc::VideoFrame healthy_frame = webrtc::VideoFrame::Builder()
                                           .set_video_frame_buffer(healthy_i420)
                                           .set_timestamp_us(100'000)
                                           .set_rtp_timestamp(9000)
                                           .build();
    EXPECT_EQ(enc.Encode(healthy_frame, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_GT(cb.frames.load(), 0);
    EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);
    EXPECT_FALSE(enc.hardware_disqualified());
    EXPECT_EQ(MfH264Encoder::IsHardwareEncoderAllowedForProcess(),
              hw_allowed_before);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }

  // Subcase B: D3D-bound async MFT emits MEError after first GPU frame ->
  // drains/recovers to non-D3D11 HW MFT and encodes subsequent frame without
  // blacklisting process HW.
  {
    auto buf = webrtc::make_ref_counted<TestD3D11TextureBuffer>(
        device, ctx, tex, 640, 360, 0);
    MockH264Transform::Config async_err_cfg{};
    async_err_cfg.async = true;
    async_err_cfg.emit_me_error_after_first_input = true;
    async_err_cfg.next_event_error_hr = DXGI_ERROR_DEVICE_RESET;
    Microsoft::WRL::ComPtr<MockH264Transform> mft_init;
    mft_init.Attach(new MockH264Transform({}));
    Microsoft::WRL::ComPtr<MockH264Transform> mft_err;
    mft_err.Attach(new MockH264Transform(async_err_cfg));
    Microsoft::WRL::ComPtr<MockH264Transform> mft_recovered;
    mft_recovered.Attach(new MockH264Transform({}));

    int act = 0;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->allow_d3d11_video_processor_stub_for_test = true;
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) return false;
          ++act;
          *out = act == 1 ? mft_init : (act == 2 ? mft_err : mft_recovered);
          return true;
        };
    const bool hw_allowed_before =
        MfH264Encoder::IsHardwareEncoderAllowedForProcess();
    MfH264Encoder enc(true, "async-me-error-recovery");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    webrtc::VideoCodec codec = MakeTestH264Codec(640, 360);
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);

    webrtc::VideoFrame f1 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(buf)
                                .set_timestamp_us(50'000)
                                .set_rtp_timestamp(4500)
                                .build();
    EXPECT_EQ(enc.Encode(f1, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);
    EXPECT_FALSE(enc.hardware_disqualified());
    EXPECT_EQ(MfH264Encoder::IsHardwareEncoderAllowedForProcess(),
              hw_allowed_before);

    auto cpu_i420 = webrtc::I420Buffer::Create(640, 360);
    webrtc::I420Buffer::SetBlack(cpu_i420.get());
    webrtc::VideoFrame f2 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(cpu_i420)
                                .set_timestamp_us(100'000)
                                .set_rtp_timestamp(9000)
                                .build();
    EXPECT_EQ(enc.Encode(f2, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_GT(cb.frames.load(), 0);
    EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);
    EXPECT_FALSE(enc.hardware_disqualified());
    EXPECT_EQ(MfH264Encoder::IsHardwareEncoderAllowedForProcess(),
              hw_allowed_before);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }

  // Subcase C: D3D-bound HW MFT rejects system-memory I420 sample after GDI /
  // privacy-shield transition -> rebinds non-D3D11 HW MFT and encodes the I420
  // frame without blacklisting process hardware; also confirms SET_D3D_MANAGER
  // rejection keeps hardware active.
  {
    auto buf = webrtc::make_ref_counted<TestD3D11TextureBuffer>(
        device, ctx, tex, 640, 360, 0);
    MockH264Transform::Config cpu_reject_cfg{};
    cpu_reject_cfg.cpu_process_input_hr = MF_E_INVALIDMEDIATYPE;
    Microsoft::WRL::ComPtr<MockH264Transform> mft_init;
    mft_init.Attach(new MockH264Transform({}));
    Microsoft::WRL::ComPtr<MockH264Transform> mft_d3d;
    mft_d3d.Attach(new MockH264Transform(cpu_reject_cfg));
    Microsoft::WRL::ComPtr<MockH264Transform> mft_rebound_cpu;
    mft_rebound_cpu.Attach(new MockH264Transform({}));

    int act = 0;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->allow_d3d11_video_processor_stub_for_test = true;
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) return false;
          ++act;
          *out = act == 1 ? mft_init : (act == 2 ? mft_d3d : mft_rebound_cpu);
          return true;
        };
    const bool hw_allowed_before =
        MfH264Encoder::IsHardwareEncoderAllowedForProcess();
    MfH264Encoder enc(true, "cpu-sample-after-d3d-bind");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    webrtc::VideoCodec codec = MakeTestH264Codec(640, 360);
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);

    // First frame binds D3D11 zero-copy cleanly.
    webrtc::VideoFrame f1 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(buf)
                                .set_timestamp_us(50'000)
                                .set_rtp_timestamp(4500)
                                .build();
    ASSERT_EQ(enc.Encode(f1, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_TRUE(enc.d3d11_zero_copy_active());

    // Second frame switches to CPU I420 (e.g. GDI fallback / privacy shield);
    // mft_d3d rejects CPU sample, encoder rebinds mft_rebound_cpu and encodes.
    auto shield_i420 = webrtc::I420Buffer::Create(640, 360);
    webrtc::I420Buffer::SetBlack(shield_i420.get());
    webrtc::VideoFrame f2 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(shield_i420)
                                .set_timestamp_us(100'000)
                                .set_rtp_timestamp(9000)
                                .build();
    ASSERT_EQ(enc.Encode(f2, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_GE(cb.frames.load(), 2);
    EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);
    EXPECT_FALSE(enc.d3d11_zero_copy_active());
    EXPECT_FALSE(enc.hardware_disqualified());
    EXPECT_EQ(MfH264Encoder::IsHardwareEncoderAllowedForProcess(),
              hw_allowed_before);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }

  // Subcase D: Hardware MFT rejects MFT_MESSAGE_SET_D3D_MANAGER -> old transform
  // is drained/released before dropping manager, rebinds CPU-mode HW MFT
  // without disqualifying process hardware, and encodes the frame cleanly.
  {
    auto buf = webrtc::make_ref_counted<TestD3D11TextureBuffer>(
        device, ctx, tex, 640, 360, 0);
    MockH264Transform::Config reject_mgr_cfg{};
    reject_mgr_cfg.set_d3d_manager_hr = E_FAIL;
    Microsoft::WRL::ComPtr<MockH264Transform> mft_init;
    mft_init.Attach(new MockH264Transform({}));
    Microsoft::WRL::ComPtr<MockH264Transform> mft_d3d_reject;
    mft_d3d_reject.Attach(new MockH264Transform(reject_mgr_cfg));
    Microsoft::WRL::ComPtr<MockH264Transform> mft_cpu_hw;
    mft_cpu_hw.Attach(new MockH264Transform({}));

    int act = 0;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->allow_d3d11_video_processor_stub_for_test = true;
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) return false;
          ++act;
          *out = act == 1 ? mft_init : (act == 2 ? mft_d3d_reject : mft_cpu_hw);
          return true;
        };
    const bool hw_allowed_before =
        MfH264Encoder::IsHardwareEncoderAllowedForProcess();
    MfH264Encoder enc(true, "reject-d3d-mgr-keep-hw");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    webrtc::VideoCodec codec = MakeTestH264Codec(640, 360);
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);

    webrtc::VideoFrame f1 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(buf)
                                .set_timestamp_us(50'000)
                                .set_rtp_timestamp(4500)
                                .build();
    ASSERT_EQ(enc.Encode(f1, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_TRUE(mft_init->drained_before_destruction());
    EXPECT_EQ(mft_d3d_reject->set_d3d_manager_calls(), 1);
    EXPECT_EQ(mft_cpu_hw->cpu_inputs(), 1);
    EXPECT_GT(cb.frames.load(), 0);
    EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);
    EXPECT_FALSE(enc.d3d11_zero_copy_active());
    EXPECT_FALSE(enc.hardware_disqualified());
    EXPECT_EQ(MfH264Encoder::IsHardwareEncoderAllowedForProcess(),
              hw_allowed_before);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }
}

TEST_F(MfH264EncoderTest, AsyncTransientNeedInputWaitPreservesD3D11ZeroCopy) {
  Microsoft::WRL::ComPtr<ID3D11Device> device;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> ctx;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> tex;
  if (!CreateTestD3D11DeviceAndTexture(640, 360, &device, &ctx, &tex)) {
    GTEST_SKIP() << "no D3D11 device available";
  }
  auto buf = webrtc::make_ref_counted<TestD3D11TextureBuffer>(
      device, ctx, tex, 640, 360, 0);

  MockH264Transform::Config cfg{};
  cfg.async = true;
  cfg.withhold_need_input_once = true;
  Microsoft::WRL::ComPtr<MockH264Transform> mft_init;
  mft_init.Attach(new MockH264Transform({}));
  Microsoft::WRL::ComPtr<MockH264Transform> mft_d3d;
  mft_d3d.Attach(new MockH264Transform(cfg));

  int act = 0;
  auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
  hooks->allow_d3d11_video_processor_stub_for_test = true;
  hooks->activate_transform =
      [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
        if (!hardware) return false;
        ++act;
        *out = act == 1 ? mft_init : mft_d3d;
        return true;
      };
  MfH264Encoder enc(true, "async-transient-wait");
  enc.SetTestHooksForTest(hooks);
  RecordingCallback cb;
  webrtc::VideoCodec codec = MakeTestH264Codec(640, 360);
  ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(enc.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);

  // Frame 1 binds D3D11 and encodes zero-copy; mft_d3d withholds the next
  // METransformNeedInput without emitting any error.
  webrtc::VideoFrame f1 = webrtc::VideoFrame::Builder()
                              .set_video_frame_buffer(buf)
                              .set_timestamp_us(50'000)
                              .set_rtp_timestamp(4500)
                              .build();
  ASSERT_EQ(enc.Encode(f1, nullptr), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_TRUE(enc.d3d11_zero_copy_active());
  EXPECT_EQ(mft_d3d->gpu_inputs(), 1);

  // Frame 2 hits transient NeedInput wait with no error: must skip cleanly
  // while preserving D3D11 zero-copy active and zero NV12 slot leak.
  webrtc::VideoFrame f2 = webrtc::VideoFrame::Builder()
                              .set_video_frame_buffer(buf)
                              .set_timestamp_us(100'000)
                              .set_rtp_timestamp(9000)
                              .build();
  ASSERT_EQ(enc.Encode(f2, nullptr), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_TRUE(enc.d3d11_zero_copy_active());
  EXPECT_EQ(enc.Nv12PoolInUseCountForTest(), 0u);
  EXPECT_EQ(mft_d3d->gpu_inputs(), 1);
  EXPECT_EQ(mft_d3d->cpu_inputs(), 0);

  // Once NeedInput resumes, Frame 3 continues on the exact same GPU pipeline.
  mft_d3d->GrantNeedInput();
  webrtc::VideoFrame f3 = webrtc::VideoFrame::Builder()
                              .set_video_frame_buffer(buf)
                              .set_timestamp_us(150'000)
                              .set_rtp_timestamp(13500)
                              .build();
  ASSERT_EQ(enc.Encode(f3, nullptr), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_TRUE(enc.d3d11_zero_copy_active());
  EXPECT_EQ(mft_d3d->gpu_inputs(), 2);
  EXPECT_EQ(mft_d3d->cpu_inputs(), 0);
  EXPECT_GE(cb.frames.load(), 2);
  EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
}

TEST_F(MfH264EncoderTest,
       AsyncWaitOutputResetTriggersLocalRecoveryWithoutGlobalBlacklist) {
  Microsoft::WRL::ComPtr<ID3D11Device> device;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> ctx;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> tex;
  if (!CreateTestD3D11DeviceAndTexture(640, 360, &device, &ctx, &tex)) {
    GTEST_SKIP() << "no D3D11 device available";
  }
  ASSERT_EQ(device->GetDeviceRemovedReason(), S_OK);
  auto buf = webrtc::make_ref_counted<TestD3D11TextureBuffer>(
      device, ctx, tex, 640, 360, 0);

  const bool hw_allowed_before =
      MfH264Encoder::IsHardwareEncoderAllowedForProcess();

  MockH264Transform::Config cfg_d3d{};
  cfg_d3d.async = true;
  cfg_d3d.withhold_need_input_once = true;
  MockH264Transform::Config cfg_cpu_hw{};
  cfg_cpu_hw.async = true;
  cfg_cpu_hw.d3d11_aware = false;

  Microsoft::WRL::ComPtr<MockH264Transform> mft_init;
  mft_init.Attach(new MockH264Transform({}));
  Microsoft::WRL::ComPtr<MockH264Transform> mft_d3d;
  mft_d3d.Attach(new MockH264Transform(cfg_d3d));
  Microsoft::WRL::ComPtr<MockH264Transform> mft_cpu_hw;
  mft_cpu_hw.Attach(new MockH264Transform(cfg_cpu_hw));

  int act = 0;
  auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
  hooks->allow_d3d11_video_processor_stub_for_test = true;
  hooks->activate_transform =
      [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
        if (!hardware) return false;
        ++act;
        if (act == 1)
          *out = mft_init;
        else if (act == 2)
          *out = mft_d3d;
        else
          *out = mft_cpu_hw;
        return true;
      };
  MfH264Encoder enc(true, "async-wait-output-reset");
  enc.SetTestHooksForTest(hooks);
  RecordingCallback cb;
  webrtc::VideoCodec codec = MakeTestH264Codec(640, 360);
  ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(enc.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);

  // Frame 1 binds D3D11 and encodes zero-copy; mft_d3d withholds NeedInput.
  webrtc::VideoFrame f1 = webrtc::VideoFrame::Builder()
                              .set_video_frame_buffer(buf)
                              .set_timestamp_us(50'000)
                              .set_rtp_timestamp(4500)
                              .build();
  ASSERT_EQ(enc.Encode(f1, nullptr), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_TRUE(enc.d3d11_zero_copy_active());
  ASSERT_EQ(mft_d3d->gpu_inputs(), 1);
  ASSERT_EQ(cb.frames.load(), 1);

  // Arm HaveOutput to arrive ONLY inside WaitForAsyncInput(20) on Frame 2,
  // failing ProcessOutput with DXGI_ERROR_DEVICE_RESET while the D3D11 device
  // itself remains healthy.
  mft_d3d->QueueDeferredHaveOutputOnInputWait(DXGI_ERROR_DEVICE_RESET);
  webrtc::VideoFrame f2 = webrtc::VideoFrame::Builder()
                              .set_video_frame_buffer(buf)
                              .set_timestamp_us(100'000)
                              .set_rtp_timestamp(9000)
                              .build();
  ASSERT_EQ(enc.Encode(f2, nullptr), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(mft_d3d->process_output_error_count(), 1);
  EXPECT_GE(act, 3);
  EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);
  EXPECT_FALSE(enc.d3d11_zero_copy_active());
  EXPECT_FALSE(enc.hardware_disqualified());
  EXPECT_EQ(MfH264Encoder::IsHardwareEncoderAllowedForProcess(),
            hw_allowed_before);
  EXPECT_EQ(mft_cpu_hw->cpu_inputs(), 1);
  EXPECT_EQ(enc.Nv12PoolInUseCountForTest(), 0u);

  // Frame 3 continues encoding cleanly on the recovered hardware MFT.
  webrtc::VideoFrame f3 = webrtc::VideoFrame::Builder()
                              .set_video_frame_buffer(buf)
                              .set_timestamp_us(150'000)
                              .set_rtp_timestamp(13500)
                              .build();
  ASSERT_EQ(enc.Encode(f3, nullptr), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(mft_cpu_hw->cpu_inputs(), 2);
  EXPECT_GE(cb.frames.load(), 3);
  EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);
  EXPECT_FALSE(enc.hardware_disqualified());
  EXPECT_EQ(MfH264Encoder::IsHardwareEncoderAllowedForProcess(),
            hw_allowed_before);
  EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
}

TEST_F(MfH264EncoderTest,
       WarpDeviceRequiresOptInStubHookAndPreservesPoolAndSecurityChecks) {
  Microsoft::WRL::ComPtr<ID3D11Device> warp_device;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> warp_ctx;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> warp_tex;
  if (!CreateTestD3D11DeviceAndTextureWithDrivers(
          640, 360, {D3D_DRIVER_TYPE_WARP}, &warp_device, &warp_ctx,
          &warp_tex)) {
    GTEST_SKIP() << "no WARP D3D11 device available";
  }
  const bool warp_has_vp =
      WarpHasRealVideoProcessor(warp_device.Get(), warp_ctx.Get());
  auto warp_buf = webrtc::make_ref_counted<TestD3D11TextureBuffer>(
      warp_device, warp_ctx, warp_tex, 640, 360, 0);
  const webrtc::VideoEncoder::Settings settings(
      webrtc::VideoEncoder::Capabilities(false), 2, 1200);
  webrtc::VideoCodec codec = MakeTestH264Codec(640, 360);

  // 1. Default TestHooks (allow_d3d11_video_processor_stub_for_test = false) and
  //    production (no hooks) never activate stub mode on WARP without real VP.
  if (!warp_has_vp) {
    MockH264Transform::Config prod_cfg{};
    Microsoft::WRL::ComPtr<MockH264Transform> mft_prod;
    mft_prod.Attach(new MockH264Transform(prod_cfg));
    auto no_stub_hooks = std::make_shared<MfH264Encoder::TestHooks>();
    EXPECT_FALSE(no_stub_hooks->allow_d3d11_video_processor_stub_for_test);
    no_stub_hooks->activate_transform =
        [mft_prod](bool, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          *out = mft_prod;
          return true;
        };
    MfH264Encoder enc_no_stub(true, "warp-no-stub");
    enc_no_stub.SetTestHooksForTest(no_stub_hooks);
    RecordingCallback cb_no_stub;
    ASSERT_EQ(enc_no_stub.RegisterEncodeCompleteCallback(&cb_no_stub),
              WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(enc_no_stub.InitEncode(&codec, settings), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoFrame f0 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(warp_buf)
                                .set_timestamp_us(50'000)
                                .set_rtp_timestamp(4500)
                                .build();
    ASSERT_EQ(enc_no_stub.Encode(f0, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_FALSE(enc_no_stub.d3d11_zero_copy_active());
    EXPECT_EQ(mft_prod->gpu_inputs(), 0);
    EXPECT_GE(mft_prod->cpu_inputs(), 1);
    EXPECT_EQ(enc_no_stub.Nv12PoolInUseCountForTest(), 0u);
    EXPECT_EQ(enc_no_stub.Release(), WEBRTC_VIDEO_CODEC_OK);
  }

  // 2. With allow_d3d11_video_processor_stub_for_test = true on WARP,
  //    zero-copy bind and Nv12GpuPool kMaxSlots lease lifecycle succeed.
  {
    MockH264Transform::Config hold_cfg{};
    hold_cfg.async = true;
    hold_cfg.hold_samples = true;
    hold_cfg.detach_buffer_on_hold = true;
    Microsoft::WRL::ComPtr<MockH264Transform> mft_hold;
    mft_hold.Attach(new MockH264Transform(hold_cfg));
    auto stub_hooks = std::make_shared<MfH264Encoder::TestHooks>();
    stub_hooks->allow_d3d11_video_processor_stub_for_test = true;
    stub_hooks->activate_transform =
        [mft_hold](bool, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          *out = mft_hold;
          return true;
        };
    MfH264Encoder enc_stub(true, "warp-stub-pool");
    enc_stub.SetTestHooksForTest(stub_hooks);
    RecordingCallback cb_stub;
    ASSERT_EQ(enc_stub.RegisterEncodeCompleteCallback(&cb_stub),
              WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(enc_stub.InitEncode(&codec, settings), WEBRTC_VIDEO_CODEC_OK);
    const size_t cap = enc_stub.Nv12PoolCapacityForTest();
    for (size_t i = 0; i < cap + 1; ++i) {
      webrtc::VideoFrame fi =
          webrtc::VideoFrame::Builder()
              .set_video_frame_buffer(warp_buf)
              .set_timestamp_us(static_cast<int64_t>(i + 1) * 50'000)
              .set_rtp_timestamp(static_cast<uint32_t>(i + 1) * 4500)
              .build();
      ASSERT_EQ(enc_stub.Encode(fi, nullptr), WEBRTC_VIDEO_CODEC_OK);
    }
    EXPECT_TRUE(enc_stub.d3d11_zero_copy_active());
    EXPECT_EQ(mft_hold->gpu_inputs(), static_cast<int>(cap));
    EXPECT_EQ(mft_hold->cpu_inputs(), 1);
    EXPECT_EQ(enc_stub.Nv12PoolInUseCountForTest(), cap);
    mft_hold->ReleaseHeldResources();
    EXPECT_EQ(enc_stub.Nv12PoolInUseCountForTest(), 0u);
    EXPECT_EQ(enc_stub.Release(), WEBRTC_VIDEO_CODEC_OK);
  }

  // 3. Even with allow_d3d11_video_processor_stub_for_test = true, an
  //    unprotected ID3D11DeviceContext is still rejected cleanly.
  {
    Microsoft::WRL::ComPtr<ID3D11DeviceContext> unprotected_ctx;
    unprotected_ctx.Attach(new UnprotectedStubContext());
    class UnprotectedWarpBuffer : public D3D11TextureBufferInterface {
     public:
      UnprotectedWarpBuffer(Microsoft::WRL::ComPtr<ID3D11Device> d,
                            Microsoft::WRL::ComPtr<ID3D11DeviceContext> u,
                            Microsoft::WRL::ComPtr<ID3D11Texture2D> t)
          : d_(std::move(d)), u_(std::move(u)), t_(std::move(t)) {}
      Type type() const override { return Type::kNative; }
      std::string storage_representation() const override {
        return std::string(kD3D11TextureBufferStorageTag);
      }
      int width() const override { return 640; }
      int height() const override { return 360; }
      webrtc::scoped_refptr<webrtc::I420BufferInterface> ToI420() override {
        auto b = webrtc::I420Buffer::Create(640, 360);
        if (b) webrtc::I420Buffer::SetBlack(b.get());
        return b;
      }
      ID3D11Device* d3d11_device() const noexcept override { return d_.Get(); }
      ID3D11DeviceContext* d3d11_context() const noexcept override {
        return u_.Get();
      }
      ID3D11Texture2D* d3d11_texture() const noexcept override {
        return t_.Get();
      }
      int texture_width() const noexcept override { return 640; }
      int texture_height() const noexcept override { return 360; }
      int rotation_degrees() const noexcept override { return 0; }
      Microsoft::WRL::ComPtr<ID3D11Device> d_;
      Microsoft::WRL::ComPtr<ID3D11DeviceContext> u_;
      Microsoft::WRL::ComPtr<ID3D11Texture2D> t_;
    };
    auto bad_buf = webrtc::make_ref_counted<UnprotectedWarpBuffer>(
        warp_device, unprotected_ctx, warp_tex);
    MockH264Transform::Config cfg{};
    Microsoft::WRL::ComPtr<MockH264Transform> mft_bad;
    mft_bad.Attach(new MockH264Transform(cfg));
    auto stub_hooks = std::make_shared<MfH264Encoder::TestHooks>();
    stub_hooks->allow_d3d11_video_processor_stub_for_test = true;
    stub_hooks->activate_transform =
        [mft_bad](bool, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          *out = mft_bad;
          return true;
        };
    MfH264Encoder enc_bad(true, "warp-unprotected");
    enc_bad.SetTestHooksForTest(stub_hooks);
    RecordingCallback cb_bad;
    ASSERT_EQ(enc_bad.RegisterEncodeCompleteCallback(&cb_bad),
              WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(enc_bad.InitEncode(&codec, settings), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoFrame f_bad = webrtc::VideoFrame::Builder()
                                   .set_video_frame_buffer(bad_buf)
                                   .set_timestamp_us(50'000)
                                   .set_rtp_timestamp(4500)
                                   .build();
    ASSERT_EQ(enc_bad.Encode(f_bad, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_FALSE(enc_bad.d3d11_zero_copy_active());
    EXPECT_EQ(mft_bad->gpu_inputs(), 0);
    EXPECT_EQ(mft_bad->cpu_inputs(), 1);
    EXPECT_EQ(enc_bad.Release(), WEBRTC_VIDEO_CODEC_OK);
  }
}

class StubVideoProcessorEnumerator final : public ID3D11VideoProcessorEnumerator {
 public:
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == __uuidof(ID3D11DeviceChild) ||
        riid == __uuidof(ID3D11VideoProcessorEnumerator)) {
      *ppv = static_cast<ID3D11VideoProcessorEnumerator*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
  ULONG STDMETHODCALLTYPE Release() override {
    ULONG n = --refs_;
    if (n == 0) delete this;
    return n;
  }
  void STDMETHODCALLTYPE GetDevice(ID3D11Device** pp) override {
    if (pp) *pp = nullptr;
  }
  HRESULT STDMETHODCALLTYPE GetPrivateData(REFGUID, UINT*, void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetPrivateData(REFGUID, UINT, const void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetPrivateDataInterface(REFGUID, const IUnknown*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetVideoProcessorContentDesc(D3D11_VIDEO_PROCESSOR_CONTENT_DESC* p) override {
    if (!p) return E_POINTER;
    *p = {};
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE CheckVideoProcessorFormat(DXGI_FORMAT, UINT* pFlags) override {
    if (!pFlags) return E_POINTER;
    *pFlags = D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_INPUT |
              D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetVideoProcessorCaps(D3D11_VIDEO_PROCESSOR_CAPS* p) override {
    if (!p) return E_POINTER;
    *p = {};
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetVideoProcessorRateConversionCaps(UINT, D3D11_VIDEO_PROCESSOR_RATE_CONVERSION_CAPS*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetVideoProcessorCustomRate(UINT, UINT, D3D11_VIDEO_PROCESSOR_CUSTOM_RATE*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetVideoProcessorFilterRange(D3D11_VIDEO_PROCESSOR_FILTER, D3D11_VIDEO_PROCESSOR_FILTER_RANGE*) override {
    return E_NOTIMPL;
  }

 private:
  std::atomic<ULONG> refs_{1};
};

class StubVideoProcessor final : public ID3D11VideoProcessor {
 public:
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == __uuidof(ID3D11DeviceChild) ||
        riid == __uuidof(ID3D11VideoProcessor)) {
      *ppv = static_cast<ID3D11VideoProcessor*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
  ULONG STDMETHODCALLTYPE Release() override {
    ULONG n = --refs_;
    if (n == 0) delete this;
    return n;
  }
  void STDMETHODCALLTYPE GetDevice(ID3D11Device** pp) override {
    if (pp) *pp = nullptr;
  }
  HRESULT STDMETHODCALLTYPE GetPrivateData(REFGUID, UINT*, void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetPrivateData(REFGUID, UINT, const void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetPrivateDataInterface(REFGUID, const IUnknown*) override {
    return E_NOTIMPL;
  }
  void STDMETHODCALLTYPE GetContentDesc(D3D11_VIDEO_PROCESSOR_CONTENT_DESC* p) override {
    if (p) *p = {};
  }
  void STDMETHODCALLTYPE GetRateConversionCaps(D3D11_VIDEO_PROCESSOR_RATE_CONVERSION_CAPS* p) override {
    if (p) *p = {};
  }

 private:
  std::atomic<ULONG> refs_{1};
};

class StubVideoProcessorInputView final : public ID3D11VideoProcessorInputView {
 public:
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == __uuidof(ID3D11DeviceChild) ||
        riid == __uuidof(ID3D11View) ||
        riid == __uuidof(ID3D11VideoProcessorInputView)) {
      *ppv = static_cast<ID3D11VideoProcessorInputView*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
  ULONG STDMETHODCALLTYPE Release() override {
    ULONG n = --refs_;
    if (n == 0) delete this;
    return n;
  }
  void STDMETHODCALLTYPE GetDevice(ID3D11Device** pp) override {
    if (pp) *pp = nullptr;
  }
  HRESULT STDMETHODCALLTYPE GetPrivateData(REFGUID, UINT*, void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetPrivateData(REFGUID, UINT, const void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetPrivateDataInterface(REFGUID, const IUnknown*) override {
    return E_NOTIMPL;
  }
  void STDMETHODCALLTYPE GetResource(ID3D11Resource** pp) override {
    if (pp) *pp = nullptr;
  }
  void STDMETHODCALLTYPE GetDesc(D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC* p) override {
    if (p) *p = {};
  }

 private:
  std::atomic<ULONG> refs_{1};
};

class StubVideoProcessorOutputView final : public ID3D11VideoProcessorOutputView {
 public:
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == __uuidof(ID3D11DeviceChild) ||
        riid == __uuidof(ID3D11View) ||
        riid == __uuidof(ID3D11VideoProcessorOutputView)) {
      *ppv = static_cast<ID3D11VideoProcessorOutputView*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
  ULONG STDMETHODCALLTYPE Release() override {
    ULONG n = --refs_;
    if (n == 0) delete this;
    return n;
  }
  void STDMETHODCALLTYPE GetDevice(ID3D11Device** pp) override {
    if (pp) *pp = nullptr;
  }
  HRESULT STDMETHODCALLTYPE GetPrivateData(REFGUID, UINT*, void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetPrivateData(REFGUID, UINT, const void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetPrivateDataInterface(REFGUID, const IUnknown*) override {
    return E_NOTIMPL;
  }
  void STDMETHODCALLTYPE GetResource(ID3D11Resource** pp) override {
    if (pp) *pp = nullptr;
  }
  void STDMETHODCALLTYPE GetDesc(D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC* p) override {
    if (p) *p = {};
  }

 private:
  std::atomic<ULONG> refs_{1};
};

class RecordingRealVpContext final : public ID3D11DeviceContext,
                                     public ID3D11VideoContext,
                                     public ID3D11Multithread {
 public:
  RecordingRealVpContext() = default;

  int set_multithread_calls() const { return set_multithread_calls_.load(); }

  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == __uuidof(ID3D11DeviceContext) ||
        riid == __uuidof(ID3D11DeviceChild)) {
      *ppv = static_cast<ID3D11DeviceContext*>(this);
      AddRef();
      return S_OK;
    }
    if (riid == __uuidof(ID3D11VideoContext)) {
      *ppv = static_cast<ID3D11VideoContext*>(this);
      AddRef();
      return S_OK;
    }
    if (riid == __uuidof(ID3D11Multithread)) {
      *ppv = static_cast<ID3D11Multithread*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
  ULONG STDMETHODCALLTYPE Release() override {
    ULONG n = --refs_;
    if (n == 0) delete this;
    return n;
  }

  // ID3D11DeviceChild
  void STDMETHODCALLTYPE GetDevice(ID3D11Device** pp) override {
    if (pp) *pp = nullptr;
  }
  HRESULT STDMETHODCALLTYPE GetPrivateData(REFGUID, UINT*, void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetPrivateData(REFGUID, UINT, const void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetPrivateDataInterface(REFGUID, const IUnknown*) override {
    return E_NOTIMPL;
  }

  // ID3D11Multithread
  void STDMETHODCALLTYPE Enter() override {}
  void STDMETHODCALLTYPE Leave() override {}
  BOOL STDMETHODCALLTYPE SetMultithreadProtected(BOOL bMTProtect) override {
    set_multithread_calls_.fetch_add(1);
    const BOOL prev = mt_protected_;
    mt_protected_ = bMTProtect;
    return prev;
  }
  BOOL STDMETHODCALLTYPE GetMultithreadProtected() override {
    return mt_protected_;
  }

  // ID3D11DeviceContext
  void STDMETHODCALLTYPE VSSetConstantBuffers(UINT, UINT, ID3D11Buffer* const*) override {}
  void STDMETHODCALLTYPE PSSetShaderResources(UINT, UINT, ID3D11ShaderResourceView* const*) override {}
  void STDMETHODCALLTYPE PSSetShader(ID3D11PixelShader*, ID3D11ClassInstance* const*, UINT) override {}
  void STDMETHODCALLTYPE PSSetSamplers(UINT, UINT, ID3D11SamplerState* const*) override {}
  void STDMETHODCALLTYPE VSSetShader(ID3D11VertexShader*, ID3D11ClassInstance* const*, UINT) override {}
  void STDMETHODCALLTYPE DrawIndexed(UINT, UINT, INT) override {}
  void STDMETHODCALLTYPE Draw(UINT, UINT) override {}
  HRESULT STDMETHODCALLTYPE Map(ID3D11Resource*, UINT, D3D11_MAP, UINT, D3D11_MAPPED_SUBRESOURCE*) override {
    return E_NOTIMPL;
  }
  void STDMETHODCALLTYPE Unmap(ID3D11Resource*, UINT) override {}
  void STDMETHODCALLTYPE PSSetConstantBuffers(UINT, UINT, ID3D11Buffer* const*) override {}
  void STDMETHODCALLTYPE IASetInputLayout(ID3D11InputLayout*) override {}
  void STDMETHODCALLTYPE IASetVertexBuffers(UINT, UINT, ID3D11Buffer* const*, const UINT*, const UINT*) override {}
  void STDMETHODCALLTYPE IASetIndexBuffer(ID3D11Buffer*, DXGI_FORMAT, UINT) override {}
  void STDMETHODCALLTYPE DrawIndexedInstanced(UINT, UINT, UINT, INT, UINT) override {}
  void STDMETHODCALLTYPE DrawInstanced(UINT, UINT, UINT, UINT) override {}
  void STDMETHODCALLTYPE GSSetConstantBuffers(UINT, UINT, ID3D11Buffer* const*) override {}
  void STDMETHODCALLTYPE GSSetShader(ID3D11GeometryShader*, ID3D11ClassInstance* const*, UINT) override {}
  void STDMETHODCALLTYPE IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY) override {}
  void STDMETHODCALLTYPE VSSetShaderResources(UINT, UINT, ID3D11ShaderResourceView* const*) override {}
  void STDMETHODCALLTYPE VSSetSamplers(UINT, UINT, ID3D11SamplerState* const*) override {}
  void STDMETHODCALLTYPE Begin(ID3D11Asynchronous*) override {}
  void STDMETHODCALLTYPE End(ID3D11Asynchronous*) override {}
  HRESULT STDMETHODCALLTYPE GetData(ID3D11Asynchronous*, void*, UINT, UINT) override {
    return E_NOTIMPL;
  }
  void STDMETHODCALLTYPE SetPredication(ID3D11Predicate*, BOOL) override {}
  void STDMETHODCALLTYPE GSSetShaderResources(UINT, UINT, ID3D11ShaderResourceView* const*) override {}
  void STDMETHODCALLTYPE GSSetSamplers(UINT, UINT, ID3D11SamplerState* const*) override {}
  void STDMETHODCALLTYPE OMSetRenderTargets(UINT, ID3D11RenderTargetView* const*, ID3D11DepthStencilView*) override {}
  void STDMETHODCALLTYPE OMSetRenderTargetsAndUnorderedAccessViews(UINT, ID3D11RenderTargetView* const*, ID3D11DepthStencilView*, UINT, UINT, ID3D11UnorderedAccessView* const*, const UINT*) override {}
  void STDMETHODCALLTYPE OMSetBlendState(ID3D11BlendState*, const FLOAT[4], UINT) override {}
  void STDMETHODCALLTYPE OMSetDepthStencilState(ID3D11DepthStencilState*, UINT) override {}
  void STDMETHODCALLTYPE SOSetTargets(UINT, ID3D11Buffer* const*, const UINT*) override {}
  void STDMETHODCALLTYPE DrawAuto() override {}
  void STDMETHODCALLTYPE DrawIndexedInstancedIndirect(ID3D11Buffer*, UINT) override {}
  void STDMETHODCALLTYPE DrawInstancedIndirect(ID3D11Buffer*, UINT) override {}
  void STDMETHODCALLTYPE Dispatch(UINT, UINT, UINT) override {}
  void STDMETHODCALLTYPE DispatchIndirect(ID3D11Buffer*, UINT) override {}
  void STDMETHODCALLTYPE RSSetState(ID3D11RasterizerState*) override {}
  void STDMETHODCALLTYPE RSSetViewports(UINT, const D3D11_VIEWPORT*) override {}
  void STDMETHODCALLTYPE RSSetScissorRects(UINT, const D3D11_RECT*) override {}
  void STDMETHODCALLTYPE CopySubresourceRegion(ID3D11Resource*, UINT, UINT, UINT, UINT, ID3D11Resource*, UINT, const D3D11_BOX*) override {}
  void STDMETHODCALLTYPE CopyResource(ID3D11Resource*, ID3D11Resource*) override {}
  void STDMETHODCALLTYPE UpdateSubresource(ID3D11Resource*, UINT, const D3D11_BOX*, const void*, UINT, UINT) override {}
  void STDMETHODCALLTYPE CopyStructureCount(ID3D11Buffer*, UINT, ID3D11UnorderedAccessView*) override {}
  void STDMETHODCALLTYPE ClearRenderTargetView(ID3D11RenderTargetView*, const FLOAT[4]) override {}
  void STDMETHODCALLTYPE ClearUnorderedAccessViewUint(ID3D11UnorderedAccessView*, const UINT[4]) override {}
  void STDMETHODCALLTYPE ClearUnorderedAccessViewFloat(ID3D11UnorderedAccessView*, const FLOAT[4]) override {}
  void STDMETHODCALLTYPE ClearDepthStencilView(ID3D11DepthStencilView*, UINT, FLOAT, UINT8) override {}
  void STDMETHODCALLTYPE GenerateMips(ID3D11ShaderResourceView*) override {}
  void STDMETHODCALLTYPE SetResourceMinLOD(ID3D11Resource*, FLOAT) override {}
  FLOAT STDMETHODCALLTYPE GetResourceMinLOD(ID3D11Resource*) override { return 0.f; }
  void STDMETHODCALLTYPE ResolveSubresource(ID3D11Resource*, UINT, ID3D11Resource*, UINT, DXGI_FORMAT) override {}
  void STDMETHODCALLTYPE ExecuteCommandList(ID3D11CommandList*, BOOL) override {}
  void STDMETHODCALLTYPE HSSetShaderResources(UINT, UINT, ID3D11ShaderResourceView* const*) override {}
  void STDMETHODCALLTYPE HSSetShader(ID3D11HullShader*, ID3D11ClassInstance* const*, UINT) override {}
  void STDMETHODCALLTYPE HSSetSamplers(UINT, UINT, ID3D11SamplerState* const*) override {}
  void STDMETHODCALLTYPE HSSetConstantBuffers(UINT, UINT, ID3D11Buffer* const*) override {}
  void STDMETHODCALLTYPE DSSetShaderResources(UINT, UINT, ID3D11ShaderResourceView* const*) override {}
  void STDMETHODCALLTYPE DSSetShader(ID3D11DomainShader*, ID3D11ClassInstance* const*, UINT) override {}
  void STDMETHODCALLTYPE DSSetSamplers(UINT, UINT, ID3D11SamplerState* const*) override {}
  void STDMETHODCALLTYPE DSSetConstantBuffers(UINT, UINT, ID3D11Buffer* const*) override {}
  void STDMETHODCALLTYPE CSSetShaderResources(UINT, UINT, ID3D11ShaderResourceView* const*) override {}
  void STDMETHODCALLTYPE CSSetUnorderedAccessViews(UINT, UINT, ID3D11UnorderedAccessView* const*, const UINT*) override {}
  void STDMETHODCALLTYPE CSSetShader(ID3D11ComputeShader*, ID3D11ClassInstance* const*, UINT) override {}
  void STDMETHODCALLTYPE CSSetSamplers(UINT, UINT, ID3D11SamplerState* const*) override {}
  void STDMETHODCALLTYPE CSSetConstantBuffers(UINT, UINT, ID3D11Buffer* const*) override {}
  void STDMETHODCALLTYPE VSGetConstantBuffers(UINT, UINT, ID3D11Buffer**) override {}
  void STDMETHODCALLTYPE PSGetShaderResources(UINT, UINT, ID3D11ShaderResourceView**) override {}
  void STDMETHODCALLTYPE PSGetShader(ID3D11PixelShader**, ID3D11ClassInstance**, UINT*) override {}
  void STDMETHODCALLTYPE PSGetSamplers(UINT, UINT, ID3D11SamplerState**) override {}
  void STDMETHODCALLTYPE VSGetShader(ID3D11VertexShader**, ID3D11ClassInstance**, UINT*) override {}
  void STDMETHODCALLTYPE PSGetConstantBuffers(UINT, UINT, ID3D11Buffer**) override {}
  void STDMETHODCALLTYPE IAGetInputLayout(ID3D11InputLayout**) override {}
  void STDMETHODCALLTYPE IAGetVertexBuffers(UINT, UINT, ID3D11Buffer**, UINT*, UINT*) override {}
  void STDMETHODCALLTYPE IAGetIndexBuffer(ID3D11Buffer**, DXGI_FORMAT*, UINT*) override {}
  void STDMETHODCALLTYPE GSGetConstantBuffers(UINT, UINT, ID3D11Buffer**) override {}
  void STDMETHODCALLTYPE GSGetShader(ID3D11GeometryShader**, ID3D11ClassInstance**, UINT*) override {}
  void STDMETHODCALLTYPE IAGetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY*) override {}
  void STDMETHODCALLTYPE VSGetShaderResources(UINT, UINT, ID3D11ShaderResourceView**) override {}
  void STDMETHODCALLTYPE VSGetSamplers(UINT, UINT, ID3D11SamplerState**) override {}
  void STDMETHODCALLTYPE GetPredication(ID3D11Predicate**, BOOL*) override {}
  void STDMETHODCALLTYPE GSGetShaderResources(UINT, UINT, ID3D11ShaderResourceView**) override {}
  void STDMETHODCALLTYPE GSGetSamplers(UINT, UINT, ID3D11SamplerState**) override {}
  void STDMETHODCALLTYPE OMGetRenderTargets(UINT, ID3D11RenderTargetView**, ID3D11DepthStencilView**) override {}
  void STDMETHODCALLTYPE OMGetRenderTargetsAndUnorderedAccessViews(UINT, ID3D11RenderTargetView**, ID3D11DepthStencilView**, UINT, UINT, ID3D11UnorderedAccessView**) override {}
  void STDMETHODCALLTYPE OMGetBlendState(ID3D11BlendState**, FLOAT[4], UINT*) override {}
  void STDMETHODCALLTYPE OMGetDepthStencilState(ID3D11DepthStencilState**, UINT*) override {}
  void STDMETHODCALLTYPE SOGetTargets(UINT, ID3D11Buffer**) override {}
  void STDMETHODCALLTYPE RSGetState(ID3D11RasterizerState**) override {}
  void STDMETHODCALLTYPE RSGetViewports(UINT*, D3D11_VIEWPORT*) override {}
  void STDMETHODCALLTYPE RSGetScissorRects(UINT*, D3D11_RECT*) override {}
  void STDMETHODCALLTYPE HSGetShaderResources(UINT, UINT, ID3D11ShaderResourceView**) override {}
  void STDMETHODCALLTYPE HSGetShader(ID3D11HullShader**, ID3D11ClassInstance**, UINT*) override {}
  void STDMETHODCALLTYPE HSGetSamplers(UINT, UINT, ID3D11SamplerState**) override {}
  void STDMETHODCALLTYPE HSGetConstantBuffers(UINT, UINT, ID3D11Buffer**) override {}
  void STDMETHODCALLTYPE DSGetShaderResources(UINT, UINT, ID3D11ShaderResourceView**) override {}
  void STDMETHODCALLTYPE DSGetShader(ID3D11DomainShader**, ID3D11ClassInstance**, UINT*) override {}
  void STDMETHODCALLTYPE DSGetSamplers(UINT, UINT, ID3D11SamplerState**) override {}
  void STDMETHODCALLTYPE DSGetConstantBuffers(UINT, UINT, ID3D11Buffer**) override {}
  void STDMETHODCALLTYPE CSGetShaderResources(UINT, UINT, ID3D11ShaderResourceView**) override {}
  void STDMETHODCALLTYPE CSGetUnorderedAccessViews(UINT, UINT, ID3D11UnorderedAccessView**) override {}
  void STDMETHODCALLTYPE CSGetShader(ID3D11ComputeShader**, ID3D11ClassInstance**, UINT*) override {}
  void STDMETHODCALLTYPE CSGetSamplers(UINT, UINT, ID3D11SamplerState**) override {}
  void STDMETHODCALLTYPE CSGetConstantBuffers(UINT, UINT, ID3D11Buffer**) override {}
  void STDMETHODCALLTYPE ClearState() override {}
  void STDMETHODCALLTYPE Flush() override {}
  D3D11_DEVICE_CONTEXT_TYPE STDMETHODCALLTYPE GetType() override {
    return D3D11_DEVICE_CONTEXT_IMMEDIATE;
  }
  UINT STDMETHODCALLTYPE GetContextFlags() override { return 0; }
  HRESULT STDMETHODCALLTYPE FinishCommandList(BOOL, ID3D11CommandList**) override {
    return E_NOTIMPL;
  }

  // ID3D11VideoContext
  HRESULT STDMETHODCALLTYPE GetDecoderBuffer(ID3D11VideoDecoder*, D3D11_VIDEO_DECODER_BUFFER_TYPE, UINT*, void**) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE ReleaseDecoderBuffer(ID3D11VideoDecoder*, D3D11_VIDEO_DECODER_BUFFER_TYPE) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE DecoderBeginFrame(ID3D11VideoDecoder*, ID3D11VideoDecoderOutputView*, UINT, const void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE DecoderEndFrame(ID3D11VideoDecoder*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SubmitDecoderBuffers(ID3D11VideoDecoder*, UINT, const D3D11_VIDEO_DECODER_BUFFER_DESC*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE DecoderExtension(ID3D11VideoDecoder*, const D3D11_VIDEO_DECODER_EXTENSION*) override {
    return E_NOTIMPL;
  }
  void STDMETHODCALLTYPE VideoProcessorSetOutputTargetRect(ID3D11VideoProcessor*, BOOL, const RECT*) override {}
  void STDMETHODCALLTYPE VideoProcessorSetOutputBackgroundColor(ID3D11VideoProcessor*, BOOL, const D3D11_VIDEO_COLOR*) override {}
  void STDMETHODCALLTYPE VideoProcessorSetOutputColorSpace(ID3D11VideoProcessor*, const D3D11_VIDEO_PROCESSOR_COLOR_SPACE*) override {}
  void STDMETHODCALLTYPE VideoProcessorSetOutputAlphaFillMode(ID3D11VideoProcessor*, D3D11_VIDEO_PROCESSOR_ALPHA_FILL_MODE, UINT) override {}
  void STDMETHODCALLTYPE VideoProcessorSetOutputConstriction(ID3D11VideoProcessor*, BOOL, SIZE) override {}
  void STDMETHODCALLTYPE VideoProcessorSetOutputStereoMode(ID3D11VideoProcessor*, BOOL) override {}
  HRESULT STDMETHODCALLTYPE VideoProcessorSetOutputExtension(ID3D11VideoProcessor*, const GUID*, UINT, void*) override {
    return E_NOTIMPL;
  }
  void STDMETHODCALLTYPE VideoProcessorGetOutputTargetRect(ID3D11VideoProcessor*, BOOL*, RECT*) override {}
  void STDMETHODCALLTYPE VideoProcessorGetOutputBackgroundColor(ID3D11VideoProcessor*, BOOL*, D3D11_VIDEO_COLOR*) override {}
  void STDMETHODCALLTYPE VideoProcessorGetOutputColorSpace(ID3D11VideoProcessor*, D3D11_VIDEO_PROCESSOR_COLOR_SPACE*) override {}
  void STDMETHODCALLTYPE VideoProcessorGetOutputAlphaFillMode(ID3D11VideoProcessor*, D3D11_VIDEO_PROCESSOR_ALPHA_FILL_MODE*, UINT*) override {}
  void STDMETHODCALLTYPE VideoProcessorGetOutputConstriction(ID3D11VideoProcessor*, BOOL*, SIZE*) override {}
  void STDMETHODCALLTYPE VideoProcessorGetOutputStereoMode(ID3D11VideoProcessor*, BOOL*) override {}
  HRESULT STDMETHODCALLTYPE VideoProcessorGetOutputExtension(ID3D11VideoProcessor*, const GUID*, UINT, void*) override {
    return E_NOTIMPL;
  }
  void STDMETHODCALLTYPE VideoProcessorSetStreamFrameFormat(ID3D11VideoProcessor*, UINT, D3D11_VIDEO_FRAME_FORMAT) override {}
  void STDMETHODCALLTYPE VideoProcessorSetStreamColorSpace(ID3D11VideoProcessor*, UINT, const D3D11_VIDEO_PROCESSOR_COLOR_SPACE*) override {}
  void STDMETHODCALLTYPE VideoProcessorSetStreamOutputRate(ID3D11VideoProcessor*, UINT, D3D11_VIDEO_PROCESSOR_OUTPUT_RATE, BOOL, const DXGI_RATIONAL*) override {}
  void STDMETHODCALLTYPE VideoProcessorSetStreamSourceRect(ID3D11VideoProcessor*, UINT, BOOL, const RECT*) override {}
  void STDMETHODCALLTYPE VideoProcessorSetStreamDestRect(ID3D11VideoProcessor*, UINT, BOOL, const RECT*) override {}
  void STDMETHODCALLTYPE VideoProcessorSetStreamAlpha(ID3D11VideoProcessor*, UINT, BOOL, FLOAT) override {}
  void STDMETHODCALLTYPE VideoProcessorSetStreamPalette(ID3D11VideoProcessor*, UINT, UINT, const UINT*) override {}
  void STDMETHODCALLTYPE VideoProcessorSetStreamPixelAspectRatio(ID3D11VideoProcessor*, UINT, BOOL, const DXGI_RATIONAL*, const DXGI_RATIONAL*) override {}
  void STDMETHODCALLTYPE VideoProcessorSetStreamLumaKey(ID3D11VideoProcessor*, UINT, BOOL, FLOAT, FLOAT) override {}
  void STDMETHODCALLTYPE VideoProcessorSetStreamStereoFormat(ID3D11VideoProcessor*, UINT, BOOL, D3D11_VIDEO_PROCESSOR_STEREO_FORMAT, BOOL, BOOL, D3D11_VIDEO_PROCESSOR_STEREO_FLIP_MODE, int) override {}
  void STDMETHODCALLTYPE VideoProcessorSetStreamAutoProcessingMode(ID3D11VideoProcessor*, UINT, BOOL) override {}
  void STDMETHODCALLTYPE VideoProcessorSetStreamFilter(ID3D11VideoProcessor*, UINT, D3D11_VIDEO_PROCESSOR_FILTER, BOOL, int) override {}
  HRESULT STDMETHODCALLTYPE VideoProcessorSetStreamExtension(ID3D11VideoProcessor*, UINT, const GUID*, UINT, void*) override {
    return E_NOTIMPL;
  }
  void STDMETHODCALLTYPE VideoProcessorGetStreamFrameFormat(ID3D11VideoProcessor*, UINT, D3D11_VIDEO_FRAME_FORMAT*) override {}
  void STDMETHODCALLTYPE VideoProcessorGetStreamColorSpace(ID3D11VideoProcessor*, UINT, D3D11_VIDEO_PROCESSOR_COLOR_SPACE*) override {}
  void STDMETHODCALLTYPE VideoProcessorGetStreamOutputRate(ID3D11VideoProcessor*, UINT, D3D11_VIDEO_PROCESSOR_OUTPUT_RATE*, BOOL*, DXGI_RATIONAL*) override {}
  void STDMETHODCALLTYPE VideoProcessorGetStreamSourceRect(ID3D11VideoProcessor*, UINT, BOOL*, RECT*) override {}
  void STDMETHODCALLTYPE VideoProcessorGetStreamDestRect(ID3D11VideoProcessor*, UINT, BOOL*, RECT*) override {}
  void STDMETHODCALLTYPE VideoProcessorGetStreamAlpha(ID3D11VideoProcessor*, UINT, BOOL*, FLOAT*) override {}
  void STDMETHODCALLTYPE VideoProcessorGetStreamPalette(ID3D11VideoProcessor*, UINT, UINT, UINT*) override {}
  void STDMETHODCALLTYPE VideoProcessorGetStreamPixelAspectRatio(ID3D11VideoProcessor*, UINT, BOOL*, DXGI_RATIONAL*, DXGI_RATIONAL*) override {}
  void STDMETHODCALLTYPE VideoProcessorGetStreamLumaKey(ID3D11VideoProcessor*, UINT, BOOL*, FLOAT*, FLOAT*) override {}
  void STDMETHODCALLTYPE VideoProcessorGetStreamStereoFormat(ID3D11VideoProcessor*, UINT, BOOL*, D3D11_VIDEO_PROCESSOR_STEREO_FORMAT*, BOOL*, BOOL*, D3D11_VIDEO_PROCESSOR_STEREO_FLIP_MODE*, int*) override {}
  void STDMETHODCALLTYPE VideoProcessorGetStreamAutoProcessingMode(ID3D11VideoProcessor*, UINT, BOOL*) override {}
  void STDMETHODCALLTYPE VideoProcessorGetStreamFilter(ID3D11VideoProcessor*, UINT, D3D11_VIDEO_PROCESSOR_FILTER, BOOL*, int*) override {}
  HRESULT STDMETHODCALLTYPE VideoProcessorGetStreamExtension(ID3D11VideoProcessor*, UINT, const GUID*, UINT, void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE VideoProcessorBlt(ID3D11VideoProcessor*, ID3D11VideoProcessorOutputView*, UINT, UINT, const D3D11_VIDEO_PROCESSOR_STREAM*) override {
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE NegotiateCryptoSessionKeyExchange(ID3D11CryptoSession*, UINT, void*) override {
    return E_NOTIMPL;
  }
  void STDMETHODCALLTYPE EncryptionBlt(ID3D11CryptoSession*, ID3D11Texture2D*, ID3D11Texture2D*, UINT, void*) override {}
  void STDMETHODCALLTYPE DecryptionBlt(ID3D11CryptoSession*, ID3D11Texture2D*, ID3D11Texture2D*, D3D11_ENCRYPTED_BLOCK_INFO*, UINT, const void*, UINT, void*) override {}
  void STDMETHODCALLTYPE StartSessionKeyRefresh(ID3D11CryptoSession*, UINT, void*) override {}
  void STDMETHODCALLTYPE FinishSessionKeyRefresh(ID3D11CryptoSession*) override {}
  HRESULT STDMETHODCALLTYPE GetEncryptionBltKey(ID3D11CryptoSession*, UINT, void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE NegotiateAuthenticatedChannelKeyExchange(ID3D11AuthenticatedChannel*, UINT, void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE QueryAuthenticatedChannel(ID3D11AuthenticatedChannel*, UINT, const void*, UINT, void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE ConfigureAuthenticatedChannel(ID3D11AuthenticatedChannel*, UINT, const void*, D3D11_AUTHENTICATED_CONFIGURE_OUTPUT*) override {
    return E_NOTIMPL;
  }
  void STDMETHODCALLTYPE VideoProcessorSetStreamRotation(ID3D11VideoProcessor*, UINT, BOOL, D3D11_VIDEO_PROCESSOR_ROTATION) override {}
  void STDMETHODCALLTYPE VideoProcessorGetStreamRotation(ID3D11VideoProcessor*, UINT, BOOL*, D3D11_VIDEO_PROCESSOR_ROTATION*) override {}

 private:
  BOOL mt_protected_ = TRUE;
  std::atomic<int> set_multithread_calls_{0};
  std::atomic<ULONG> refs_{1};
};

class RecordingRealVpDevice final : public ID3D11Device,
                                    public ID3D11VideoDevice {
 public:
  RecordingRealVpDevice(Microsoft::WRL::ComPtr<ID3D11Device> inner,
                        Microsoft::WRL::ComPtr<RecordingRealVpContext> ctx)
      : inner_(std::move(inner)), ctx_(std::move(ctx)) {}

  void fail_device_removed_on_or_after(int call_index) {
    fail_from_call_.store(call_index);
  }
  int device_removed_calls() const { return device_removed_calls_.load(); }

  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == __uuidof(ID3D11Device)) {
      *ppv = static_cast<ID3D11Device*>(this);
      AddRef();
      return S_OK;
    }
    if (riid == __uuidof(ID3D11VideoDevice)) {
      *ppv = static_cast<ID3D11VideoDevice*>(this);
      AddRef();
      return S_OK;
    }
    return inner_->QueryInterface(riid, ppv);
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
  ULONG STDMETHODCALLTYPE Release() override {
    ULONG n = --refs_;
    if (n == 0) delete this;
    return n;
  }

  // ID3D11Device
  HRESULT STDMETHODCALLTYPE CreateBuffer(const D3D11_BUFFER_DESC* d, const D3D11_SUBRESOURCE_DATA* s, ID3D11Buffer** out) override {
    return inner_->CreateBuffer(d, s, out);
  }
  HRESULT STDMETHODCALLTYPE CreateTexture1D(const D3D11_TEXTURE1D_DESC* d, const D3D11_SUBRESOURCE_DATA* s, ID3D11Texture1D** out) override {
    return inner_->CreateTexture1D(d, s, out);
  }
  HRESULT STDMETHODCALLTYPE CreateTexture2D(const D3D11_TEXTURE2D_DESC* d, const D3D11_SUBRESOURCE_DATA* s, ID3D11Texture2D** out) override {
    HRESULT hr = inner_->CreateTexture2D(d, s, out);
    if (FAILED(hr) && d && d->Format == DXGI_FORMAT_NV12) {
      D3D11_TEXTURE2D_DESC bgra = *d;
      bgra.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
      hr = inner_->CreateTexture2D(&bgra, s, out);
    }
    return hr;
  }
  HRESULT STDMETHODCALLTYPE CreateTexture3D(const D3D11_TEXTURE3D_DESC* d, const D3D11_SUBRESOURCE_DATA* s, ID3D11Texture3D** out) override {
    return inner_->CreateTexture3D(d, s, out);
  }
  HRESULT STDMETHODCALLTYPE CreateShaderResourceView(ID3D11Resource* r, const D3D11_SHADER_RESOURCE_VIEW_DESC* d, ID3D11ShaderResourceView** out) override {
    return inner_->CreateShaderResourceView(r, d, out);
  }
  HRESULT STDMETHODCALLTYPE CreateUnorderedAccessView(ID3D11Resource* r, const D3D11_UNORDERED_ACCESS_VIEW_DESC* d, ID3D11UnorderedAccessView** out) override {
    return inner_->CreateUnorderedAccessView(r, d, out);
  }
  HRESULT STDMETHODCALLTYPE CreateRenderTargetView(ID3D11Resource* r, const D3D11_RENDER_TARGET_VIEW_DESC* d, ID3D11RenderTargetView** out) override {
    return inner_->CreateRenderTargetView(r, d, out);
  }
  HRESULT STDMETHODCALLTYPE CreateDepthStencilView(ID3D11Resource* r, const D3D11_DEPTH_STENCIL_VIEW_DESC* d, ID3D11DepthStencilView** out) override {
    return inner_->CreateDepthStencilView(r, d, out);
  }
  HRESULT STDMETHODCALLTYPE CreateInputLayout(const D3D11_INPUT_ELEMENT_DESC* e, UINT n, const void* b, SIZE_T bl, ID3D11InputLayout** out) override {
    return inner_->CreateInputLayout(e, n, b, bl, out);
  }
  HRESULT STDMETHODCALLTYPE CreateVertexShader(const void* b, SIZE_T l, ID3D11ClassLinkage* c, ID3D11VertexShader** out) override {
    return inner_->CreateVertexShader(b, l, c, out);
  }
  HRESULT STDMETHODCALLTYPE CreateGeometryShader(const void* b, SIZE_T l, ID3D11ClassLinkage* c, ID3D11GeometryShader** out) override {
    return inner_->CreateGeometryShader(b, l, c, out);
  }
  HRESULT STDMETHODCALLTYPE CreateGeometryShaderWithStreamOutput(const void* b, SIZE_T l, const D3D11_SO_DECLARATION_ENTRY* e, UINT ne, const UINT* s, UINT ns, UINT rs, ID3D11ClassLinkage* c, ID3D11GeometryShader** out) override {
    return inner_->CreateGeometryShaderWithStreamOutput(b, l, e, ne, s, ns, rs, c, out);
  }
  HRESULT STDMETHODCALLTYPE CreatePixelShader(const void* b, SIZE_T l, ID3D11ClassLinkage* c, ID3D11PixelShader** out) override {
    return inner_->CreatePixelShader(b, l, c, out);
  }
  HRESULT STDMETHODCALLTYPE CreateHullShader(const void* b, SIZE_T l, ID3D11ClassLinkage* c, ID3D11HullShader** out) override {
    return inner_->CreateHullShader(b, l, c, out);
  }
  HRESULT STDMETHODCALLTYPE CreateDomainShader(const void* b, SIZE_T l, ID3D11ClassLinkage* c, ID3D11DomainShader** out) override {
    return inner_->CreateDomainShader(b, l, c, out);
  }
  HRESULT STDMETHODCALLTYPE CreateComputeShader(const void* b, SIZE_T l, ID3D11ClassLinkage* c, ID3D11ComputeShader** out) override {
    return inner_->CreateComputeShader(b, l, c, out);
  }
  HRESULT STDMETHODCALLTYPE CreateClassLinkage(ID3D11ClassLinkage** out) override {
    return inner_->CreateClassLinkage(out);
  }
  HRESULT STDMETHODCALLTYPE CreateBlendState(const D3D11_BLEND_DESC* d, ID3D11BlendState** out) override {
    return inner_->CreateBlendState(d, out);
  }
  HRESULT STDMETHODCALLTYPE CreateDepthStencilState(const D3D11_DEPTH_STENCIL_DESC* d, ID3D11DepthStencilState** out) override {
    return inner_->CreateDepthStencilState(d, out);
  }
  HRESULT STDMETHODCALLTYPE CreateRasterizerState(const D3D11_RASTERIZER_DESC* d, ID3D11RasterizerState** out) override {
    return inner_->CreateRasterizerState(d, out);
  }
  HRESULT STDMETHODCALLTYPE CreateSamplerState(const D3D11_SAMPLER_DESC* d, ID3D11SamplerState** out) override {
    return inner_->CreateSamplerState(d, out);
  }
  HRESULT STDMETHODCALLTYPE CreateQuery(const D3D11_QUERY_DESC* d, ID3D11Query** out) override {
    return inner_->CreateQuery(d, out);
  }
  HRESULT STDMETHODCALLTYPE CreatePredicate(const D3D11_QUERY_DESC* d, ID3D11Predicate** out) override {
    return inner_->CreatePredicate(d, out);
  }
  HRESULT STDMETHODCALLTYPE CreateCounter(const D3D11_COUNTER_DESC* d, ID3D11Counter** out) override {
    return inner_->CreateCounter(d, out);
  }
  HRESULT STDMETHODCALLTYPE CreateDeferredContext(UINT f, ID3D11DeviceContext** out) override {
    return inner_->CreateDeferredContext(f, out);
  }
  HRESULT STDMETHODCALLTYPE OpenSharedResource(HANDLE h, REFIID r, void** out) override {
    return inner_->OpenSharedResource(h, r, out);
  }
  HRESULT STDMETHODCALLTYPE CheckFormatSupport(DXGI_FORMAT f, UINT* out) override {
    return inner_->CheckFormatSupport(f, out);
  }
  HRESULT STDMETHODCALLTYPE CheckMultisampleQualityLevels(DXGI_FORMAT f, UINT s, UINT* out) override {
    return inner_->CheckMultisampleQualityLevels(f, s, out);
  }
  void STDMETHODCALLTYPE CheckCounterInfo(D3D11_COUNTER_INFO* out) override {
    inner_->CheckCounterInfo(out);
  }
  HRESULT STDMETHODCALLTYPE CheckCounter(const D3D11_COUNTER_DESC* d, D3D11_COUNTER_TYPE* t, UINT* a, LPSTR sn, UINT* nl, LPSTR su, UINT* ul, LPSTR sd, UINT* dl) override {
    return inner_->CheckCounter(d, t, a, sn, nl, su, ul, sd, dl);
  }
  HRESULT STDMETHODCALLTYPE CheckFeatureSupport(D3D11_FEATURE f, void* d, UINT s) override {
    return inner_->CheckFeatureSupport(f, d, s);
  }
  HRESULT STDMETHODCALLTYPE GetPrivateData(REFGUID g, UINT* s, void* d) override {
    return inner_->GetPrivateData(g, s, d);
  }
  HRESULT STDMETHODCALLTYPE SetPrivateData(REFGUID g, UINT s, const void* d) override {
    return inner_->SetPrivateData(g, s, d);
  }
  HRESULT STDMETHODCALLTYPE SetPrivateDataInterface(REFGUID g, const IUnknown* d) override {
    return inner_->SetPrivateDataInterface(g, d);
  }
  D3D_FEATURE_LEVEL STDMETHODCALLTYPE GetFeatureLevel() override {
    return inner_->GetFeatureLevel();
  }
  UINT STDMETHODCALLTYPE GetCreationFlags() override {
    return inner_->GetCreationFlags();
  }
  HRESULT STDMETHODCALLTYPE GetDeviceRemovedReason() override {
    const int call = device_removed_calls_.fetch_add(1) + 1;
    const int threshold = fail_from_call_.load();
    if (threshold > 0 && call >= threshold) {
      return DXGI_ERROR_DEVICE_REMOVED;
    }
    return inner_->GetDeviceRemovedReason();
  }
  void STDMETHODCALLTYPE GetImmediateContext(ID3D11DeviceContext** out) override {
    if (out) {
      *out = ctx_.Get();
      if (*out) (*out)->AddRef();
    }
  }
  HRESULT STDMETHODCALLTYPE SetExceptionMode(UINT f) override {
    return inner_->SetExceptionMode(f);
  }
  UINT STDMETHODCALLTYPE GetExceptionMode() override {
    return inner_->GetExceptionMode();
  }

  // ID3D11VideoDevice
  HRESULT STDMETHODCALLTYPE CreateVideoDecoder(const D3D11_VIDEO_DECODER_DESC*, const D3D11_VIDEO_DECODER_CONFIG*, ID3D11VideoDecoder**) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE CreateVideoProcessor(ID3D11VideoProcessorEnumerator*, UINT, ID3D11VideoProcessor** ppVideoProcessor) override {
    if (!ppVideoProcessor) return E_POINTER;
    *ppVideoProcessor = new StubVideoProcessor();
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE CreateAuthenticatedChannel(D3D11_AUTHENTICATED_CHANNEL_TYPE, ID3D11AuthenticatedChannel**) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE CreateCryptoSession(const GUID*, const GUID*, const GUID*, ID3D11CryptoSession**) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE CreateVideoDecoderOutputView(ID3D11Resource*, const D3D11_VIDEO_DECODER_OUTPUT_VIEW_DESC*, ID3D11VideoDecoderOutputView**) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE CreateVideoProcessorInputView(ID3D11Resource*, ID3D11VideoProcessorEnumerator*, const D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC*, ID3D11VideoProcessorInputView** ppVPIView) override {
    if (!ppVPIView) return E_POINTER;
    *ppVPIView = new StubVideoProcessorInputView();
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE CreateVideoProcessorOutputView(ID3D11Resource*, ID3D11VideoProcessorEnumerator*, const D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC*, ID3D11VideoProcessorOutputView** ppVPOView) override {
    if (!ppVPOView) return E_POINTER;
    *ppVPOView = new StubVideoProcessorOutputView();
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE CreateVideoProcessorEnumerator(const D3D11_VIDEO_PROCESSOR_CONTENT_DESC*, ID3D11VideoProcessorEnumerator** ppEnum) override {
    if (!ppEnum) return E_POINTER;
    *ppEnum = new StubVideoProcessorEnumerator();
    return S_OK;
  }
  UINT STDMETHODCALLTYPE GetVideoDecoderProfileCount() override { return 0; }
  HRESULT STDMETHODCALLTYPE GetVideoDecoderProfile(UINT, GUID*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE CheckVideoDecoderFormat(const GUID*, DXGI_FORMAT, BOOL*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetVideoDecoderConfigCount(const D3D11_VIDEO_DECODER_DESC*, UINT*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetVideoDecoderConfig(const D3D11_VIDEO_DECODER_DESC*, UINT, D3D11_VIDEO_DECODER_CONFIG*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetContentProtectionCaps(const GUID*, const GUID*, D3D11_VIDEO_CONTENT_PROTECTION_CAPS*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE CheckCryptoKeyExchange(const GUID*, const GUID*, UINT, GUID*) override {
    return E_NOTIMPL;
  }

 private:
  Microsoft::WRL::ComPtr<ID3D11Device> inner_;
  Microsoft::WRL::ComPtr<RecordingRealVpContext> ctx_;
  std::atomic<int> device_removed_calls_{0};
  std::atomic<int> fail_from_call_{0};
  std::atomic<ULONG> refs_{1};
};

TEST_F(MfH264EncoderTest,
       RealVpCacheHitPreservesDeviceRemovedRecoveryAndZeroExtraChecks) {
  Microsoft::WRL::ComPtr<ID3D11Device> raw_device;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> raw_ctx;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> raw_tex;
  if (!CreateTestD3D11DeviceAndTexture(640, 360, &raw_device, &raw_ctx,
                                       &raw_tex)) {
    GTEST_SKIP() << "no D3D11 device available";
  }
  const webrtc::VideoEncoder::Settings settings(
      webrtc::VideoEncoder::Capabilities(false), 2, 1200);
  webrtc::VideoCodec codec = MakeTestH264Codec(640, 360);

  // Subcase A: When a real VP cache hit occurs on frame 2 and the device is
  // removed immediately after EnsureD3D11PipelineForFrameLocked's entry check,
  // EnsureVideoProcessorForDeviceLocked must not re-check GetDeviceRemovedReason
  // or SetMultithreadProtected; ConvertD3D11FrameLocked must catch device_lost
  // so Encode returns WEBRTC_VIDEO_CODEC_ERROR when recovery fails and
  // ToI420() returns nullptr (instead of dropping into ToI420() -> OK).
  {
    Microsoft::WRL::ComPtr<RecordingRealVpContext> rec_ctx;
    rec_ctx.Attach(new RecordingRealVpContext());
    Microsoft::WRL::ComPtr<RecordingRealVpDevice> rec_dev;
    rec_dev.Attach(new RecordingRealVpDevice(raw_device, rec_ctx));

    MockH264Transform::Config cfg{};
    Microsoft::WRL::ComPtr<MockH264Transform> mft_gpu;
    mft_gpu.Attach(new MockH264Transform(cfg));

    int activate_calls = 0;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    EXPECT_FALSE(hooks->allow_d3d11_video_processor_stub_for_test);
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) return false;
          ++activate_calls;
          if (activate_calls <= 2) {
            *out = mft_gpu;
            return true;
          }
          return false;
        };

    MfH264Encoder enc(true, "real-vp-cache-hit-unrecoverable");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(enc.InitEncode(&codec, settings), WEBRTC_VIDEO_CODEC_OK);

    auto unreadable_buf = webrtc::make_ref_counted<UnreadableD3D11Buffer>(
        rec_dev, rec_ctx, raw_tex, 640, 360);
    webrtc::VideoFrame f1 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(unreadable_buf)
                                .set_timestamp_us(50'000)
                                .set_rtp_timestamp(4500)
                                .build();
    ASSERT_EQ(enc.Encode(f1, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_TRUE(enc.d3d11_zero_copy_active());
    EXPECT_EQ(mft_gpu->gpu_inputs(), 1);
    EXPECT_EQ(unreadable_buf->to_i420_calls.load(), 0);

    const int mt_before = rec_ctx->set_multithread_calls();
    const int removed_before = rec_dev->device_removed_calls();
    // On frame 2, entry check calls GetDeviceRemovedReason() once (S_OK).
    // Fail on the very next call (removed_before + 2), which must occur in
    // ConvertD3D11FrameLocked rather than EnsureVideoProcessorForDeviceLocked.
    rec_dev->fail_device_removed_on_or_after(removed_before + 2);

    webrtc::VideoFrame f2 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(unreadable_buf)
                                .set_timestamp_us(100'000)
                                .set_rtp_timestamp(9000)
                                .build();
    EXPECT_EQ(enc.Encode(f2, nullptr), WEBRTC_VIDEO_CODEC_ERROR);
    EXPECT_EQ(rec_ctx->set_multithread_calls() - mt_before, 1);
    EXPECT_EQ(rec_dev->device_removed_calls() - removed_before, 2);
    EXPECT_EQ(unreadable_buf->to_i420_calls.load(), 0);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }

  // Subcase B: When recovery succeeds and cached ToI420() is available, the
  // ConvertD3D11FrameLocked failure path must request a keyframe on the
  // recovered transform (CODECAPI_AVEncVideoForceKeyFrame).
  {
    Microsoft::WRL::ComPtr<RecordingRealVpContext> rec_ctx;
    rec_ctx.Attach(new RecordingRealVpContext());
    Microsoft::WRL::ComPtr<RecordingRealVpDevice> rec_dev;
    rec_dev.Attach(new RecordingRealVpDevice(raw_device, rec_ctx));

    MockH264Transform::Config cfg_gpu{};
    Microsoft::WRL::ComPtr<MockH264Transform> mft_gpu;
    mft_gpu.Attach(new MockH264Transform(cfg_gpu));

    MockH264Transform::Config cfg_cpu{};
    cfg_cpu.d3d11_aware = false;
    cfg_cpu.track_codec_api = true;
    Microsoft::WRL::ComPtr<MockH264Transform> mft_recovered;
    mft_recovered.Attach(new MockH264Transform(cfg_cpu));

    int activate_calls = 0;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) return false;
          ++activate_calls;
          *out = activate_calls <= 2 ? mft_gpu : mft_recovered;
          return true;
        };

    MfH264Encoder enc(true, "real-vp-cache-hit-recovered");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(enc.InitEncode(&codec, settings), WEBRTC_VIDEO_CODEC_OK);

    auto readable_buf = webrtc::make_ref_counted<TestD3D11TextureBuffer>(
        rec_dev, rec_ctx, raw_tex, 640, 360, 0);
    webrtc::VideoFrame f1 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(readable_buf)
                                .set_timestamp_us(50'000)
                                .set_rtp_timestamp(4500)
                                .build();
    ASSERT_EQ(enc.Encode(f1, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_TRUE(enc.d3d11_zero_copy_active());

    const int mt_before = rec_ctx->set_multithread_calls();
    const int removed_before = rec_dev->device_removed_calls();
    rec_dev->fail_device_removed_on_or_after(removed_before + 2);

    webrtc::VideoFrame f2 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(readable_buf)
                                .set_timestamp_us(100'000)
                                .set_rtp_timestamp(9000)
                                .build();
    ASSERT_EQ(enc.Encode(f2, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_FALSE(enc.d3d11_zero_copy_active());
    EXPECT_EQ(rec_ctx->set_multithread_calls() - mt_before, 1);
    EXPECT_EQ(rec_dev->device_removed_calls() - removed_before, 2);
    EXPECT_EQ(mft_recovered->cpu_inputs(), 1);
    EXPECT_EQ(mft_recovered->force_keyframe_calls(), 1);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }
}

TEST_F(MfH264EncoderTest, ToleratesCaptureJitterWithoutHalvingFpsAndKeepsHardware) {
  auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
  Microsoft::WRL::ComPtr<MockH264Transform> mft;
  MockH264Transform::Config cfg{};
  cfg.async = false;
  cfg.d3d11_aware = false;
  cfg.width = 640;
  cfg.height = 360;
  cfg.fps = 30;
  mft.Attach(new MockH264Transform(cfg));
  hooks->activate_transform =
      [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
        if (!hardware) return false;
        *out = mft;
        return true;
      };

  QualityPreference pref;
  pref.max_height = 0;
  pref.max_fps = 30;
  pref.max_bitrate_bps = 0;
  SetMfH264QualityPreferenceForSession("jitter-hw-test", pref);

  MfH264Encoder enc(/*prefer_hardware=*/true, "jitter-hw-test");
  enc.SetTestHooksForTest(hooks);
  RecordingCallback cb;
  ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);

  webrtc::VideoCodec codec{};
  codec.codecType = webrtc::kVideoCodecH264;
  codec.width = 1920;
  codec.height = 1080;
  codec.startBitrate = 6000;
  codec.minBitrate = 350;
  codec.maxBitrate = 15000;
  codec.maxFramerate = 30;
  codec.numberOfSimulcastStreams = 1;
  codec.mode = webrtc::VideoCodecMode::kScreensharing;
  codec.active = true;
  ASSERT_EQ(enc.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);
  EXPECT_TRUE(enc.HighResolutionTimerActiveForTest());

  auto frame_buf = webrtc::I420Buffer::Create(1920, 1080);
  webrtc::I420Buffer::SetBlack(frame_buf.get());
  // Simulate 30 fps frames arriving 10% early due to capture timer jitter
  // (30,000 us vs 33,333 us nominal): every frame must still be encoded
  // on hardware without dropping every other frame.
  for (int i = 0; i < 4; ++i) {
    webrtc::VideoFrame f = webrtc::VideoFrame::Builder()
                               .set_video_frame_buffer(frame_buf)
                               .set_timestamp_us(100'000 + i * 30'000)
                               .set_rtp_timestamp(static_cast<uint32_t>(i * 2700))
                               .build();
    ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
  }
  EXPECT_EQ(mft->cpu_inputs(), 4);
  EXPECT_FALSE(enc.hardware_disqualified());
  EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);

  // Updating fps at the same resolution dynamically updates pacing/timer
  // in place without MFT teardown; high-resolution timer must stay active
  // while initialized_ == true and clear only on Release().
  pref.max_fps = 60;
  SetMfH264QualityPreferenceForSession("jitter-hw-test", pref);
  webrtc::VideoEncoder::RateControlParameters bump;
  ASSERT_TRUE(bump.bitrate.SetBitrate(0, 0, 12'000'000));
  enc.SetRates(bump);
  webrtc::VideoFrame f_reconf = webrtc::VideoFrame::Builder()
                                    .set_video_frame_buffer(frame_buf)
                                    .set_timestamp_us(240'000)
                                    .set_rtp_timestamp(21'600)
                                    .build();
  ASSERT_EQ(enc.Encode(f_reconf, nullptr), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_TRUE(enc.HighResolutionTimerActiveForTest());

  EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_FALSE(enc.HighResolutionTimerActiveForTest());
}

TEST_F(MfH264EncoderTest, Hardware4kFailureStepsDownTo1080pBeforeDisqualification) {
  auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
  MockH264Transform::Config cfg{};
  cfg.async = false;
  cfg.d3d11_aware = false;
  cfg.max_frame_height = 1080;
  cfg.width = 1920;
  cfg.height = 1080;
  cfg.fps = 30;
  Microsoft::WRL::ComPtr<MockH264Transform> mft;
  mft.Attach(new MockH264Transform(cfg));

  int hw_attempts = 0;
  hooks->activate_transform =
      [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
        if (!hardware) return false;
        ++hw_attempts;
        *out = mft;
        return true;
      };

  QualityPreference pref;
  pref.max_height = 0;
  pref.max_fps = 30;
  pref.max_bitrate_bps = 15'000'000;
  SetMfH264QualityPreferenceForSession("intel-4k-stepdown", pref);

  MfH264Encoder enc(/*prefer_hardware=*/true, "intel-4k-stepdown");
  enc.SetTestHooksForTest(hooks);
  RecordingCallback cb;
  ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);

  webrtc::VideoCodec codec = MakeTestH264Codec(3840, 2160);
  codec.startBitrate = 15'000;
  codec.maxBitrate = 15'000;
  ASSERT_EQ(enc.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);

  const MfH264RuntimeDiagnostics diag = enc.GetRuntimeDiagnostics();
  EXPECT_TRUE(diag.initialized);
  EXPECT_TRUE(diag.hardware);
  EXPECT_FALSE(enc.hardware_disqualified());
  EXPECT_EQ(diag.width, 1920);
  EXPECT_EQ(diag.height, 1080);
  EXPECT_GE(hw_attempts, 2);

  auto frame_buf = webrtc::I420Buffer::Create(3840, 2160);
  webrtc::I420Buffer::SetBlack(frame_buf.get());
  webrtc::VideoFrame f = webrtc::VideoFrame::Builder()
                             .set_video_frame_buffer(frame_buf)
                             .set_timestamp_us(100'000)
                             .set_rtp_timestamp(9'000)
                             .build();
  ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(cb.frames.load(), 1);
  EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
}

TEST_F(MfH264EncoderTest, Runtime4kHardwareFailureStepsDownTo1080pThenClampsSoftwareFallback) {
  // Subcase A: 4K hardware ProcessInput fails -> steps down to 1080p hardware.
  {
    MockH264Transform::Config cfg_4k{};
    cfg_4k.async = false;
    cfg_4k.d3d11_aware = false;
    cfg_4k.cpu_process_input_hr = E_FAIL;
    cfg_4k.width = 3840;
    cfg_4k.height = 2160;
    Microsoft::WRL::ComPtr<MockH264Transform> mft_4k;
    mft_4k.Attach(new MockH264Transform(cfg_4k));

    MockH264Transform::Config cfg_1080{};
    cfg_1080.async = false;
    cfg_1080.d3d11_aware = false;
    cfg_1080.max_frame_height = 1080;
    cfg_1080.width = 1920;
    cfg_1080.height = 1080;
    Microsoft::WRL::ComPtr<MockH264Transform> mft_1080;
    mft_1080.Attach(new MockH264Transform(cfg_1080));

    int hw_activate = 0;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) return false;
          ++hw_activate;
          *out = (hw_activate == 1) ? mft_4k : mft_1080;
          return true;
        };

    QualityPreference pref;
    pref.max_height = 0;
    pref.max_fps = 30;
    pref.max_bitrate_bps = 15'000'000;
    SetMfH264QualityPreferenceForSession("runtime-4k-hw-stepdown", pref);

    MfH264Encoder enc(/*prefer_hardware=*/true, "runtime-4k-hw-stepdown");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(3840, 2160);
    codec.startBitrate = 15'000;
    codec.maxBitrate = 15'000;
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);

    auto frame_buf = webrtc::I420Buffer::Create(3840, 2160);
    webrtc::I420Buffer::SetBlack(frame_buf.get());
    webrtc::VideoFrame f = webrtc::VideoFrame::Builder()
                               .set_video_frame_buffer(frame_buf)
                               .set_timestamp_us(100'000)
                               .set_rtp_timestamp(9'000)
                               .build();
    ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
    const MfH264RuntimeDiagnostics diag = enc.GetRuntimeDiagnostics();
    EXPECT_TRUE(diag.hardware);
    EXPECT_FALSE(enc.hardware_disqualified());
    EXPECT_EQ(diag.width, 1920);
    EXPECT_EQ(diag.height, 1080);
    EXPECT_EQ(cb.frames.load(), 1);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }

  // Subcase B: stalled/errored async hardware fallback clears async/pending state
  // and steps down 4K -> 1080p hardware before capping software MFT <= 1080p.
  {
    MockH264Transform::Config hw_cfg{};
    hw_cfg.async = true;
    hw_cfg.d3d11_aware = false;
    hw_cfg.emit_me_error_after_first_input = true;
    hw_cfg.next_event_error_hr = E_FAIL;
    hw_cfg.width = 1920;
    hw_cfg.height = 1080;
    std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;

    MockH264Transform::Config sw_cfg{};
    sw_cfg.async = false;
    sw_cfg.d3d11_aware = false;
    sw_cfg.max_frame_height = 1080;
    sw_cfg.width = 1920;
    sw_cfg.height = 1080;
    Microsoft::WRL::ComPtr<MockH264Transform> sw_mft;
    sw_mft.Attach(new MockH264Transform(sw_cfg));

    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (hardware) {
            Microsoft::WRL::ComPtr<MockH264Transform> next_hw;
            next_hw.Attach(new MockH264Transform(hw_cfg));
            hw_mfts.push_back(next_hw);
            *out = next_hw;
            return true;
          }
          *out = sw_mft;
          return true;
        };

    QualityPreference pref;
    pref.max_height = 0;
    pref.max_fps = 30;
    pref.max_bitrate_bps = 15'000'000;
    SetMfH264QualityPreferenceForSession("stalled-async-sw-cap", pref);

    MfH264Encoder enc(/*prefer_hardware=*/true, "stalled-async-sw-cap");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(3840, 2160);
    codec.startBitrate = 15'000;
    codec.maxBitrate = 15'000;
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);

    auto frame_buf = webrtc::I420Buffer::Create(3840, 2160);
    webrtc::I420Buffer::SetBlack(frame_buf.get());
    for (int i = 0; i < 8; ++i) {
      webrtc::VideoFrame f = webrtc::VideoFrame::Builder()
                                 .set_video_frame_buffer(frame_buf)
                                 .set_timestamp_us(100'000 + i * 33'333)
                                 .set_rtp_timestamp(static_cast<uint32_t>(i * 3000))
                                 .build();
      ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
    }
    const MfH264RuntimeDiagnostics diag = enc.GetRuntimeDiagnostics();
    EXPECT_EQ(hw_mfts.size(), 2u);
    EXPECT_FALSE(diag.hardware);
    EXPECT_TRUE(enc.hardware_disqualified());
    EXPECT_EQ(diag.width, 1920);
    EXPECT_EQ(diag.height, 1080);
    EXPECT_GT(cb.frames.load(), 0);
    EXPECT_GT(sw_mft->cpu_inputs(), 0);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }
}

TEST_F(MfH264EncoderTest,
       HardwareFirstOutputTimeoutWaits1500MsBeforeFallbackAndSurvivesOutput) {
  // Subcase A1 (15fps throttled drain): default 2500 kbps selects 1080p15, so
  // alternating 33.3ms frames throttle at input. Even on a throttled frame,
  // pending async output granted at 1499ms must still be pumped & drained
  // without inflating encode_calls or tripping premature SW fallback.
  {
    int64_t fake_now_ms = 1'000;
    MockH264Transform::Config hw_cfg{};
    hw_cfg.async = true;
    hw_cfg.d3d11_aware = false;
    hw_cfg.withhold_have_output = true;
    hw_cfg.width = 1920;
    hw_cfg.height = 1080;
    Microsoft::WRL::ComPtr<MockH264Transform> hw_mft;
    hw_mft.Attach(new MockH264Transform(hw_cfg));

    MockH264Transform::Config sw_cfg{};
    sw_cfg.async = false;
    sw_cfg.d3d11_aware = false;
    sw_cfg.width = 1920;
    sw_cfg.height = 1080;
    Microsoft::WRL::ComPtr<MockH264Transform> sw_mft;
    sw_mft.Attach(new MockH264Transform(sw_cfg));

    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->now_ms = [&]() { return fake_now_ms; };
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          *out = hardware ? hw_mft : sw_mft;
          return true;
        };

    MfH264Encoder enc(/*prefer_hardware=*/true, "hw-1500ms-survives");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(1920, 1080);
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);

    auto frame_buf = webrtc::I420Buffer::Create(1920, 1080);
    webrtc::I420Buffer::SetBlack(frame_buf.get());
    const int64_t times_ms[] = {1'000, 1'033, 1'068, 1'100, 1'250, 2'499};
    for (size_t i = 0; i < std::size(times_ms); ++i) {
      fake_now_ms = times_ms[i];
      if (i == 5) {
        hw_mft->GrantHaveOutput();
      }
      webrtc::VideoFrame f =
          webrtc::VideoFrame::Builder()
              .set_video_frame_buffer(frame_buf)
              .set_timestamp_us(100'000 + static_cast<int64_t>(i) * 33'333)
              .set_rtp_timestamp(static_cast<uint32_t>(i * 3000))
              .build();
      ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
      EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);
      EXPECT_FALSE(enc.hardware_disqualified());
    }
    EXPECT_GT(cb.frames.load(), 0);
    EXPECT_EQ(hw_mft->cpu_inputs(), 3);
    EXPECT_EQ(enc.GetPerformanceDiagnostics().encode_calls, 3u);
    EXPECT_EQ(sw_mft->cpu_inputs(), 0);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }

  // Subcase A2 (30fps bounded queue): at 6000 kbps (1080p30), cold-start async
  // hardware accepts up to 3 inputs with delayed first output across 68ms,
  // 250ms, and 1499ms; excess inputs hit kDropInputWaitForOutput without
  // premature fallback, and emitting output at 1499ms keeps HW alive.
  {
    int64_t fake_now_ms = 1'000;
    MockH264Transform::Config hw_cfg{};
    hw_cfg.async = true;
    hw_cfg.d3d11_aware = false;
    hw_cfg.withhold_have_output = true;
    hw_cfg.width = 1920;
    hw_cfg.height = 1080;
    Microsoft::WRL::ComPtr<MockH264Transform> hw_mft;
    hw_mft.Attach(new MockH264Transform(hw_cfg));

    MockH264Transform::Config sw_cfg{};
    sw_cfg.async = false;
    sw_cfg.d3d11_aware = false;
    sw_cfg.width = 1920;
    sw_cfg.height = 1080;
    Microsoft::WRL::ComPtr<MockH264Transform> sw_mft;
    sw_mft.Attach(new MockH264Transform(sw_cfg));

    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->now_ms = [&]() { return fake_now_ms; };
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          *out = hardware ? hw_mft : sw_mft;
          return true;
        };

    MfH264Encoder enc(/*prefer_hardware=*/true, "hw-1500ms-survives-30fps");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(1920, 1080);
    codec.startBitrate = 6'000;
    codec.maxBitrate = 8'000;
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);

    auto frame_buf = webrtc::I420Buffer::Create(1920, 1080);
    webrtc::I420Buffer::SetBlack(frame_buf.get());
    const int64_t times_ms[] = {1'000, 1'033, 1'068, 1'100, 1'250, 2'499};
    for (size_t i = 0; i < std::size(times_ms); ++i) {
      fake_now_ms = times_ms[i];
      if (i == 5) {
        hw_mft->GrantHaveOutput();
      }
      webrtc::VideoFrame f =
          webrtc::VideoFrame::Builder()
              .set_video_frame_buffer(frame_buf)
              .set_timestamp_us(100'000 + static_cast<int64_t>(i) * 33'333)
              .set_rtp_timestamp(static_cast<uint32_t>(i * 3000))
              .build();
      ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
      EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);
      EXPECT_FALSE(enc.hardware_disqualified());
      if (i == 2 || i == 3 || i == 4) {
        EXPECT_EQ(hw_mft->cpu_inputs(), 3);
      }
    }
    EXPECT_GT(cb.frames.load(), 0);
    EXPECT_EQ(hw_mft->cpu_inputs(), 4);
    EXPECT_EQ(sw_mft->cpu_inputs(), 0);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }

  // Subcase A3: async MEError observed while draining a throttled frame must
  // still trigger hardware fallback rather than swallowing or sticking in HW.
  {
    MockH264Transform::Config hw_cfg{};
    hw_cfg.async = true;
    hw_cfg.d3d11_aware = false;
    hw_cfg.withhold_have_output = true;
    hw_cfg.width = 1920;
    hw_cfg.height = 1080;
    Microsoft::WRL::ComPtr<MockH264Transform> hw_mft;
    hw_mft.Attach(new MockH264Transform(hw_cfg));

    MockH264Transform::Config sw_cfg{};
    sw_cfg.async = false;
    sw_cfg.d3d11_aware = false;
    sw_cfg.width = 1920;
    sw_cfg.height = 1080;
    Microsoft::WRL::ComPtr<MockH264Transform> sw_mft;
    sw_mft.Attach(new MockH264Transform(sw_cfg));

    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          *out = hardware ? hw_mft : sw_mft;
          return true;
        };

    MfH264Encoder enc(/*prefer_hardware=*/true, "hw-throttled-me-error");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(1920, 1080);
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);

    auto frame_buf = webrtc::I420Buffer::Create(1920, 1080);
    webrtc::I420Buffer::SetBlack(frame_buf.get());
    webrtc::VideoFrame f0 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(frame_buf)
                                .set_timestamp_us(100'000)
                                .set_rtp_timestamp(0)
                                .build();
    ASSERT_EQ(enc.Encode(f0, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);

    hw_mft->QueueEvent(MEError, GUID_NULL, E_FAIL, nullptr);
    webrtc::VideoFrame f1 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(frame_buf)
                                .set_timestamp_us(133'333)
                                .set_rtp_timestamp(3'000)
                                .build();
    ASSERT_EQ(enc.Encode(f1, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_FALSE(enc.GetRuntimeDiagnostics().hardware);
    EXPECT_TRUE(enc.hardware_disqualified());

    webrtc::VideoFrame f2 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(frame_buf)
                                .set_timestamp_us(166'666)
                                .set_rtp_timestamp(6'000)
                                .build();
    ASSERT_EQ(enc.Encode(f2, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_GT(cb.frames.load(), 0);
    EXPECT_GT(sw_mft->cpu_inputs(), 0);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }

  // Subcase B: when output never arrives, 68ms / 250ms / 1499ms keep waiting
  // and fallback fires at exact 1500ms, including when NeedInput stops early.
  {
    int64_t fake_now_ms = 1'000;
    MockH264Transform::Config hw_cfg{};
    hw_cfg.async = true;
    hw_cfg.d3d11_aware = false;
    hw_cfg.withhold_have_output = true;
    hw_cfg.withhold_need_input_after_init = true;
    hw_cfg.width = 1920;
    hw_cfg.height = 1080;
    Microsoft::WRL::ComPtr<MockH264Transform> hw_mft;
    hw_mft.Attach(new MockH264Transform(hw_cfg));

    MockH264Transform::Config sw_cfg{};
    sw_cfg.async = false;
    sw_cfg.d3d11_aware = false;
    sw_cfg.max_frame_height = 1080;
    sw_cfg.width = 1920;
    sw_cfg.height = 1080;
    Microsoft::WRL::ComPtr<MockH264Transform> sw_mft;
    sw_mft.Attach(new MockH264Transform(sw_cfg));

    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->now_ms = [&]() { return fake_now_ms; };
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          *out = hardware ? hw_mft : sw_mft;
          return true;
        };

    MfH264Encoder enc(/*prefer_hardware=*/true, "hw-1500ms-timeout");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(1920, 1080);
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);

    auto frame_buf = webrtc::I420Buffer::Create(1920, 1080);
    webrtc::I420Buffer::SetBlack(frame_buf.get());
    const int64_t wait_times_ms[] = {1'000, 1'033, 1'068, 1'100, 1'250, 2'499};
    for (size_t i = 0; i < std::size(wait_times_ms); ++i) {
      fake_now_ms = wait_times_ms[i];
      webrtc::VideoFrame f =
          webrtc::VideoFrame::Builder()
              .set_video_frame_buffer(frame_buf)
              .set_timestamp_us(100'000 + static_cast<int64_t>(i) * 33'333)
              .set_rtp_timestamp(static_cast<uint32_t>(i * 3000))
              .build();
      ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
      EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);
      EXPECT_EQ(sw_mft->cpu_inputs(), 0);
    }

    fake_now_ms = 2'500;
    webrtc::VideoFrame overdue_frame =
        webrtc::VideoFrame::Builder()
            .set_video_frame_buffer(frame_buf)
            .set_timestamp_us(400'000)
            .set_rtp_timestamp(21'000)
            .build();
    ASSERT_EQ(enc.Encode(overdue_frame, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_FALSE(enc.GetRuntimeDiagnostics().hardware);
    EXPECT_TRUE(enc.hardware_disqualified());
    EXPECT_GT(sw_mft->cpu_inputs(), 0);
    EXPECT_GT(cb.frames.load(), 0);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }
}

TEST_F(MfH264EncoderTest,
       D3d11RecoveryAndResolutionStepDownReconvert4kSampleTo1080p) {
  Microsoft::WRL::ComPtr<ID3D11Device> device;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> ctx;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> tex;
  if (!CreateTestD3D11DeviceAndTexture(3840, 2160, &device, &ctx, &tex)) {
    GTEST_SKIP() << "no D3D11 device available";
  }

  // 1st activation: D3D11-aware 4K hardware transform that fails GPU input.
  MockH264Transform::Config d3d_4k_cfg{};
  d3d_4k_cfg.async = false;
  d3d_4k_cfg.d3d11_aware = true;
  d3d_4k_cfg.gpu_process_input_hr = E_FAIL;
  d3d_4k_cfg.width = 3840;
  d3d_4k_cfg.height = 2160;
  Microsoft::WRL::ComPtr<MockH264Transform> mft_d3d_4k;
  mft_d3d_4k.Attach(new MockH264Transform(d3d_4k_cfg));

  // 2nd activation (CPU-mode 4K HW rebind): fails ProcessInput at 4K so
  // Encode steps down to 1080p hardware on the very same frame.
  MockH264Transform::Config cpu_4k_cfg{};
  cpu_4k_cfg.async = false;
  cpu_4k_cfg.d3d11_aware = false;
  cpu_4k_cfg.cpu_process_input_hr = E_FAIL;
  cpu_4k_cfg.width = 3840;
  cpu_4k_cfg.height = 2160;
  Microsoft::WRL::ComPtr<MockH264Transform> mft_cpu_4k;
  mft_cpu_4k.Attach(new MockH264Transform(cpu_4k_cfg));

  // 3rd activation: 1080p hardware transform expecting 1920x1080 NV12 bytes.
  MockH264Transform::Config hw_1080_cfg{};
  hw_1080_cfg.async = false;
  hw_1080_cfg.d3d11_aware = false;
  hw_1080_cfg.max_frame_height = 1080;
  hw_1080_cfg.width = 1920;
  hw_1080_cfg.height = 1080;
  Microsoft::WRL::ComPtr<MockH264Transform> mft_hw_1080;
  mft_hw_1080.Attach(new MockH264Transform(hw_1080_cfg));

  int hw_activations = 0;
  auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
  hooks->allow_d3d11_video_processor_stub_for_test = true;
  hooks->activate_transform =
      [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
        if (!hardware) return false;
        ++hw_activations;
        if (hw_activations <= 2) {
          *out = mft_d3d_4k;
        } else if (hw_activations == 3) {
          *out = mft_cpu_4k;
        } else {
          *out = mft_hw_1080;
        }
        return true;
      };

  QualityPreference pref;
  pref.max_height = 0;
  pref.max_fps = 30;
  pref.max_bitrate_bps = 15'000'000;
  SetMfH264QualityPreferenceForSession("d3d11-4k-to-1080p-sample", pref);

  MfH264Encoder enc(/*prefer_hardware=*/true, "d3d11-4k-to-1080p-sample");
  enc.SetTestHooksForTest(hooks);
  RecordingCallback cb;
  ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
  webrtc::VideoCodec codec = MakeTestH264Codec(3840, 2160);
  codec.startBitrate = 15'000;
  codec.maxBitrate = 15'000;
  ASSERT_EQ(enc.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);

  auto d3d_buf = webrtc::make_ref_counted<TestD3D11TextureBuffer>(
      device, ctx, tex, 3840, 2160, 0);
  webrtc::VideoFrame f = webrtc::VideoFrame::Builder()
                             .set_video_frame_buffer(d3d_buf)
                             .set_timestamp_us(100'000)
                             .set_rtp_timestamp(9'000)
                             .build();
  ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
  const MfH264RuntimeDiagnostics diag = enc.GetRuntimeDiagnostics();
  EXPECT_TRUE(diag.hardware);
  EXPECT_EQ(diag.width, 1920);
  EXPECT_EQ(diag.height, 1080);
  EXPECT_GT(cb.frames.load(), 0);
  ASSERT_FALSE(mft_hw_1080->cpu_input_byte_lengths().empty());
  EXPECT_EQ(mft_hw_1080->cpu_input_byte_lengths().back(),
            static_cast<DWORD>(1920 * 1080 * 3 / 2));
  EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
}

TEST_F(MfH264EncoderTest,
       D3d11ReconfigureActivatesSingleHardwareTransformAndUnbindsOld) {
  Microsoft::WRL::ComPtr<ID3D11Device> device;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> ctx;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> tex;
  if (!CreateTestD3D11DeviceAndTexture(2560, 1440, &device, &ctx, &tex)) {
    GTEST_SKIP() << "no D3D11 device available";
  }

  MockH264Transform::Config d3d_cfg{};
  d3d_cfg.async = false;
  d3d_cfg.d3d11_aware = true;
  d3d_cfg.width = 2560;
  d3d_cfg.height = 1440;

  std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;
  auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
  hooks->allow_d3d11_video_processor_stub_for_test = true;
  hooks->activate_transform =
      [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
        if (!hardware) return false;
        Microsoft::WRL::ComPtr<MockH264Transform> next;
        next.Attach(new MockH264Transform(d3d_cfg));
        hw_mfts.push_back(next);
        *out = next;
        return true;
      };

  QualityPreference pref;
  pref.max_height = 0;
  pref.max_fps = 0;
  pref.max_bitrate_bps = 0;
  SetMfH264QualityPreferenceForSession("d3d11-single-reconfigure", pref);

  MfH264Encoder enc(/*prefer_hardware=*/true, "d3d11-single-reconfigure");
  enc.SetTestHooksForTest(hooks);
  RecordingCallback cb;
  ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
  webrtc::VideoCodec codec = MakeTestH264Codec(2560, 1440);
  codec.startBitrate = 6'000;
  codec.maxBitrate = 25'000;
  ASSERT_EQ(enc.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(hw_mfts.size(), 1u);

  auto d3d_buf = webrtc::make_ref_counted<TestD3D11TextureBuffer>(
      device, ctx, tex, 2560, 1440, 0);
  webrtc::VideoFrame f1 = webrtc::VideoFrame::Builder()
                              .set_video_frame_buffer(d3d_buf)
                              .set_timestamp_us(100'000)
                              .set_rtp_timestamp(9'000)
                              .build();
  ASSERT_EQ(enc.Encode(f1, nullptr), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(hw_mfts.size(), 2u);
  EXPECT_EQ(hw_mfts[0]->shutdown_calls(), 1);
  EXPECT_EQ(hw_mfts[0]->set_d3d_manager_zero_calls(), 0);
  EXPECT_TRUE(enc.d3d11_zero_copy_active());

  // Bump rate so SelectQuality changes resolution 1080p30 -> 1440p60 and sets
  // reconfigure_pending_ = true. Reconfigure must shut down the previous
  // D3D11 MFT first, then activate exactly ONE D3D11 MFT (not CPU+D3D11).
  webrtc::VideoEncoder::RateControlParameters bump;
  ASSERT_TRUE(bump.bitrate.SetBitrate(0, 0, 14'000'000));
  bump.framerate_fps = 60.0;
  enc.SetRates(bump);

  webrtc::VideoFrame f2 = webrtc::VideoFrame::Builder()
                              .set_video_frame_buffer(d3d_buf)
                              .set_timestamp_us(200'000)
                              .set_rtp_timestamp(18'000)
                              .build();
  ASSERT_EQ(enc.Encode(f2, nullptr), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(hw_mfts.size(), 3u);
  EXPECT_EQ(hw_mfts[1]->set_d3d_manager_calls(), 1);
  // Regression counterfactual: MFT_MESSAGE_SET_D3D_MANAGER(0) on a dying
  // transform causes 0xc0000374 heap corruption on IvyBridge mfx_mft_h264ve_64.dll.
  EXPECT_EQ(hw_mfts[1]->set_d3d_manager_zero_calls(), 0);
  EXPECT_TRUE(hw_mfts[1]->d3d_manager_bound());
  EXPECT_TRUE(hw_mfts[1]->drained_before_destruction());
  EXPECT_EQ(hw_mfts[1]->shutdown_calls(), 1);
  EXPECT_EQ(hw_mfts[2]->set_d3d_manager_calls(), 1);
  EXPECT_EQ(hw_mfts[2]->gpu_inputs(), 1);
  EXPECT_TRUE(enc.d3d11_zero_copy_active());

  // Mixed I420 frame (or readback/rotated frame) after single-activation D3D11
  // Reconfigure (when video_processor_ was reset) must still convert & encode
  // without allocating another hardware transform, followed by GPU frames.
  auto i420_buf = webrtc::I420Buffer::Create(2560, 1440);
  webrtc::I420Buffer::SetBlack(i420_buf.get());
  webrtc::VideoFrame f_cpu = webrtc::VideoFrame::Builder()
                                 .set_video_frame_buffer(i420_buf)
                                 .set_timestamp_us(250'000)
                                 .set_rtp_timestamp(22'500)
                                 .build();
  ASSERT_EQ(enc.Encode(f_cpu, nullptr), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(hw_mfts.size(), 3u);
  EXPECT_EQ(hw_mfts[2]->cpu_inputs(), 1);
  EXPECT_EQ(hw_mfts[2]->gpu_inputs(), 1);

  webrtc::VideoFrame f_gpu = webrtc::VideoFrame::Builder()
                                 .set_video_frame_buffer(d3d_buf)
                                 .set_timestamp_us(300'000)
                                 .set_rtp_timestamp(27'000)
                                 .build();
  ASSERT_EQ(enc.Encode(f_gpu, nullptr), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(hw_mfts.size(), 3u);
  EXPECT_EQ(hw_mfts[2]->gpu_inputs(), 2);
  EXPECT_EQ(cb.frames.load(), 4);
  EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(hw_mfts[2]->set_d3d_manager_zero_calls(), 0);
  EXPECT_TRUE(hw_mfts[2]->drained_before_destruction());
  EXPECT_EQ(hw_mfts[2]->shutdown_calls(), 1);
}

TEST_F(MfH264EncoderTest,
       HighFpsStepDownLatchesHardwareCeilingAndStopsSetRatesReconfigureLoop) {
  MockH264Transform::Config hw_cfg{};
  hw_cfg.async = false;
  hw_cfg.d3d11_aware = false;
  hw_cfg.max_fps = 60;
  hw_cfg.width = 1920;
  hw_cfg.height = 1080;

  std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;
  auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
  hooks->activate_transform =
      [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
        if (!hardware) return false;
        Microsoft::WRL::ComPtr<MockH264Transform> next;
        next.Attach(new MockH264Transform(hw_cfg));
        hw_mfts.push_back(next);
        *out = next;
        return true;
      };

  QualityPreference pref;
  pref.max_height = 0;
  pref.max_fps = 0;
  pref.max_bitrate_bps = 0;
  SetMfH264QualityPreferenceForSession("hw-fps-latch-no-thrash", pref);

  MfH264Encoder enc(/*prefer_hardware=*/true, "hw-fps-latch-no-thrash");
  enc.SetTestHooksForTest(hooks);
  RecordingCallback cb;
  ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
  webrtc::VideoCodec codec = MakeTestH264Codec(1920, 1080);
  codec.startBitrate = 50'000;
  codec.maxBitrate = 100'000;
  ASSERT_EQ(enc.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);

  // Tried 240fps (fail) -> 120fps (fail) -> 60fps (pass). Both discarded
  // transforms must have been shut down cleanly.
  ASSERT_EQ(hw_mfts.size(), 3u);
  EXPECT_EQ(hw_mfts[0]->shutdown_calls(), 1);
  EXPECT_EQ(hw_mfts[1]->shutdown_calls(), 1);
  EXPECT_EQ(hw_mfts[2]->shutdown_calls(), 0);
  EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);
  EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, 60);

  auto frame_buf = webrtc::I420Buffer::Create(1920, 1080);
  webrtc::I420Buffer::SetBlack(frame_buf.get());
  for (int i = 0; i < 5; ++i) {
    webrtc::VideoEncoder::RateControlParameters high_bwe;
    ASSERT_TRUE(high_bwe.bitrate.SetBitrate(0, 0, 100'000'000));
    high_bwe.framerate_fps = 240.0;
    enc.SetRates(high_bwe);

    webrtc::VideoFrame f = webrtc::VideoFrame::Builder()
                               .set_video_frame_buffer(frame_buf)
                               .set_timestamp_us(100'000 + i * 50'000)
                               .set_rtp_timestamp(static_cast<uint32_t>(i * 4500))
                               .build();
    ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
  }
  EXPECT_EQ(hw_mfts.size(), 3u);
  EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);
  EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, 60);
  EXPECT_EQ(cb.frames.load(), 5);
  EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(hw_mfts[2]->shutdown_calls(), 1);
}

TEST_F(MfH264EncoderTest,
       TransformsAreShutDownAcrossResolutionStepDownAndRelease) {
  {
    MockH264Transform::Config hw_cfg{};
    hw_cfg.async = false;
    hw_cfg.d3d11_aware = false;
    hw_cfg.max_frame_height = 1080;
    hw_cfg.width = 1920;
    hw_cfg.height = 1080;

    std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) return false;
          Microsoft::WRL::ComPtr<MockH264Transform> next;
          next.Attach(new MockH264Transform(hw_cfg));
          hw_mfts.push_back(next);
          *out = next;
          return true;
        };

    QualityPreference pref;
    pref.max_height = 0;
    pref.max_fps = 60;
    pref.max_bitrate_bps = 30'000'000;
    SetMfH264QualityPreferenceForSession("shutdown-4k-stepdown", pref);

    MfH264Encoder enc(/*prefer_hardware=*/true, "shutdown-4k-stepdown");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(3840, 2160);
    codec.startBitrate = 25'000;
    codec.maxBitrate = 30'000;
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);

    // 2160p60 attempt fails at SetOutputType, then steps down to 1080p60 HW.
    ASSERT_EQ(hw_mfts.size(), 2u);
    EXPECT_EQ(hw_mfts[0]->shutdown_calls(), 1);
    EXPECT_EQ(hw_mfts[1]->shutdown_calls(), 0);
    EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().height, 1080);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, 60);

    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_EQ(hw_mfts[1]->shutdown_calls(), 1);
    // Repeated Release() must stay idempotent without double Shutdown().
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_EQ(hw_mfts[1]->shutdown_calls(), 1);
  }

  // Resolution change (1440p60 -> 1080p30) triggers Reconfigure() and shuts down
  // the replaced MFT cleanly.
  {
    MockH264Transform::Config hw_cfg{};
    hw_cfg.async = false;
    hw_cfg.d3d11_aware = false;
    hw_cfg.width = 2560;
    hw_cfg.height = 1440;

    std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) return false;
          Microsoft::WRL::ComPtr<MockH264Transform> next;
          next.Attach(new MockH264Transform(hw_cfg));
          hw_mfts.push_back(next);
          *out = next;
          return true;
        };

    QualityPreference pref;
    pref.max_height = 0;
    pref.max_fps = 60;
    pref.max_bitrate_bps = 30'000'000;
    SetMfH264QualityPreferenceForSession("shutdown-res-reconfigure", pref);

    MfH264Encoder enc(/*prefer_hardware=*/true, "shutdown-res-reconfigure");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(2560, 1440);
    codec.startBitrate = 14'000;
    codec.maxBitrate = 30'000;
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(hw_mfts.size(), 1u);

    webrtc::VideoEncoder::RateControlParameters lower;
    ASSERT_TRUE(lower.bitrate.SetBitrate(0, 0, 6'000'000));
    lower.framerate_fps = 30.0;
    enc.SetRates(lower);

    auto frame_buf = webrtc::I420Buffer::Create(2560, 1440);
    webrtc::I420Buffer::SetBlack(frame_buf.get());
    webrtc::VideoFrame f = webrtc::VideoFrame::Builder()
                               .set_video_frame_buffer(frame_buf)
                               .set_timestamp_us(100'000)
                               .set_rtp_timestamp(9'000)
                               .build();
    ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(hw_mfts.size(), 2u);
    EXPECT_EQ(hw_mfts[0]->shutdown_calls(), 1);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().height, 1080);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_EQ(hw_mfts[1]->shutdown_calls(), 1);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_EQ(hw_mfts[1]->shutdown_calls(), 1);
  }
}

TEST_F(MfH264EncoderTest,
       RuntimeHighFpsHardwareFailureStepsDownTo60FpsBeforeDisqualifying) {
  MockH264Transform::Config hw_240_cfg{};
  hw_240_cfg.async = true;
  hw_240_cfg.d3d11_aware = false;
  hw_240_cfg.emit_me_error_after_first_input = true;
  hw_240_cfg.next_event_error_hr = E_FAIL;
  hw_240_cfg.width = 1920;
  hw_240_cfg.height = 1080;
  Microsoft::WRL::ComPtr<MockH264Transform> hw_240_mft;
  hw_240_mft.Attach(new MockH264Transform(hw_240_cfg));

  MockH264Transform::Config hw_60_cfg{};
  hw_60_cfg.async = true;
  hw_60_cfg.d3d11_aware = false;
  hw_60_cfg.max_fps = 60;
  hw_60_cfg.width = 1920;
  hw_60_cfg.height = 1080;
  Microsoft::WRL::ComPtr<MockH264Transform> hw_60_mft;
  hw_60_mft.Attach(new MockH264Transform(hw_60_cfg));

  MockH264Transform::Config sw_cfg{};
  sw_cfg.async = false;
  sw_cfg.d3d11_aware = false;
  sw_cfg.max_frame_height = 1080;
  sw_cfg.max_fps = 60;
  sw_cfg.max_bitrate_bps = 25'000'000;
  sw_cfg.width = 1920;
  sw_cfg.height = 1080;
  Microsoft::WRL::ComPtr<MockH264Transform> sw_mft;
  sw_mft.Attach(new MockH264Transform(sw_cfg));

  int hw_act = 0;
  auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
  hooks->activate_transform =
      [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
        if (!hardware) {
          *out = sw_mft;
          return true;
        }
        ++hw_act;
        *out = hw_act == 1 ? hw_240_mft : hw_60_mft;
        return true;
      };

  QualityPreference pref;
  pref.max_height = 0;
  pref.max_fps = 0;
  pref.max_bitrate_bps = 0;
  SetMfH264QualityPreferenceForSession("hw-240-stepdown-60", pref);

  MfH264Encoder enc(/*prefer_hardware=*/true, "hw-240-stepdown-60");
  enc.SetTestHooksForTest(hooks);
  RecordingCallback cb;
  ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
  webrtc::VideoCodec codec = MakeTestH264Codec(1920, 1080);
  codec.startBitrate = 25'000;
  codec.maxBitrate = 100'000;
  ASSERT_EQ(enc.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, 240);

  auto frame_buf = webrtc::I420Buffer::Create(1920, 1080);
  webrtc::I420Buffer::SetBlack(frame_buf.get());
  webrtc::VideoFrame f0 = webrtc::VideoFrame::Builder()
                              .set_video_frame_buffer(frame_buf)
                              .set_timestamp_us(100'000)
                              .set_rtp_timestamp(0)
                              .build();
  ASSERT_EQ(enc.Encode(f0, nullptr), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(hw_240_mft->shutdown_calls(), 1);
  EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);
  EXPECT_FALSE(enc.hardware_disqualified());
  EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, 60);
  EXPECT_EQ(sw_mft->cpu_inputs(), 0);

  // Subsequent high-bitrate SetRates must stay at 60fps HW and keep producing.
  webrtc::VideoEncoder::RateControlParameters high_bwe;
  ASSERT_TRUE(high_bwe.bitrate.SetBitrate(0, 0, 100'000'000));
  high_bwe.framerate_fps = 240.0;
  enc.SetRates(high_bwe);

  webrtc::VideoFrame f1 = webrtc::VideoFrame::Builder()
                              .set_video_frame_buffer(frame_buf)
                              .set_timestamp_us(150'000)
                              .set_rtp_timestamp(4'500)
                              .build();
  ASSERT_EQ(enc.Encode(f1, nullptr), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);
  EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, 60);
  EXPECT_GT(cb.frames.load(), 0);
  EXPECT_EQ(sw_mft->cpu_inputs(), 0);

  // If 60fps hardware ALSO fails at runtime, only THEN disqualify HW -> SW.
  hw_60_mft->QueueEvent(MEError, GUID_NULL, E_FAIL, nullptr);
  webrtc::VideoFrame f2 = webrtc::VideoFrame::Builder()
                              .set_video_frame_buffer(frame_buf)
                              .set_timestamp_us(200'000)
                              .set_rtp_timestamp(9'000)
                              .build();
  ASSERT_EQ(enc.Encode(f2, nullptr), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(hw_60_mft->shutdown_calls(), 1);
  EXPECT_FALSE(enc.GetRuntimeDiagnostics().hardware);
  EXPECT_TRUE(enc.hardware_disqualified());

  webrtc::VideoFrame f3 = webrtc::VideoFrame::Builder()
                              .set_video_frame_buffer(frame_buf)
                              .set_timestamp_us(250'000)
                              .set_rtp_timestamp(13'500)
                              .build();
  ASSERT_EQ(enc.Encode(f3, nullptr), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_GT(sw_mft->cpu_inputs(), 0);
  EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(sw_mft->shutdown_calls(), 1);
}

TEST_F(MfH264EncoderTest,
       SoftwareFallbackCaps240FpsAnd182MbpsAndProducesFrames) {
  // Subcase A: 4K@240fps at 182.8 Mbps fails HW and falls back to SW that
  // rejects >1080p, >60fps, or >50 Mbps. Software must clamp to <=1080p60 and
  // <=25 Mbps instead of failing SetOutputType with initialized_ == false.
  {
    MockH264Transform::Config hw_cfg{};
    hw_cfg.async = true;
    hw_cfg.d3d11_aware = false;
    hw_cfg.emit_me_error_after_first_input = true;
    hw_cfg.next_event_error_hr = E_FAIL;
    hw_cfg.width = 3840;
    hw_cfg.height = 2160;
    Microsoft::WRL::ComPtr<MockH264Transform> hw_mft;
    hw_mft.Attach(new MockH264Transform(hw_cfg));

    MockH264Transform::Config sw_cfg{};
    sw_cfg.async = false;
    sw_cfg.d3d11_aware = false;
    sw_cfg.max_frame_height = 1080;
    sw_cfg.max_fps = 60;
    sw_cfg.max_bitrate_bps = 50'000'000;
    sw_cfg.width = 1920;
    sw_cfg.height = 1080;
    Microsoft::WRL::ComPtr<MockH264Transform> sw_mft;
    sw_mft.Attach(new MockH264Transform(sw_cfg));

    int hw_act = 0;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (hardware) {
            if (++hw_act > 1) return false;
            *out = hw_mft;
            return true;
          }
          *out = sw_mft;
          return true;
        };

    QualityPreference pref;
    pref.max_height = 0;
    pref.max_fps = 0;
    pref.max_bitrate_bps = 0;
    SetMfH264QualityPreferenceForSession("sw-cap-182mbps-240fps", pref);

    MfH264Encoder enc(/*prefer_hardware=*/true, "sw-cap-182mbps-240fps");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(3840, 2160);
    codec.startBitrate = 182'800;
    codec.maxBitrate = 200'000;
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);

    auto frame_buf = webrtc::I420Buffer::Create(3840, 2160);
    webrtc::I420Buffer::SetBlack(frame_buf.get());
    webrtc::VideoFrame f0 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(frame_buf)
                                .set_timestamp_us(100'000)
                                .set_rtp_timestamp(0)
                                .build();
    ASSERT_EQ(enc.Encode(f0, nullptr), WEBRTC_VIDEO_CODEC_OK);

    const MfH264RuntimeDiagnostics sw_diag = enc.GetRuntimeDiagnostics();
    EXPECT_TRUE(sw_diag.initialized);
    EXPECT_FALSE(sw_diag.hardware);
    EXPECT_LE(sw_diag.height, 1080);
    EXPECT_LE(sw_diag.fps, 60);
    EXPECT_LE(sw_diag.bitrate_bps, kSoftwareEncoderMaxBitrateBps);

    // Subsequent SetRates(182.8 Mbps) must remain clamped in software mode and
    // continue emitting encoded frames rather than stalling at +0/0.
    webrtc::VideoEncoder::RateControlParameters high_bwe;
    ASSERT_TRUE(high_bwe.bitrate.SetBitrate(0, 0, 182'800'000));
    high_bwe.framerate_fps = 60.0;
    enc.SetRates(high_bwe);
    EXPECT_LE(enc.GetRuntimeDiagnostics().fps, 60);
    EXPECT_LE(enc.GetRuntimeDiagnostics().bitrate_bps,
              kSoftwareEncoderMaxBitrateBps);

    webrtc::VideoFrame f1 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(frame_buf)
                                .set_timestamp_us(150'000)
                                .set_rtp_timestamp(4'500)
                                .build();
    ASSERT_EQ(enc.Encode(f1, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_GT(sw_mft->cpu_inputs(), 0);
    EXPECT_GT(cb.frames.load(), 0);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }

  // Subcase B: constrained software MFT rejecting 60fps steps down through
  // {30, 15} and latches software_max_fps_ so it initializes cleanly and
  // keeps producing frames.
  {
    MockH264Transform::Config sw_30_cfg{};
    sw_30_cfg.async = false;
    sw_30_cfg.d3d11_aware = false;
    sw_30_cfg.max_frame_height = 1080;
    sw_30_cfg.max_fps = 30;
    sw_30_cfg.max_bitrate_bps = kSoftwareEncoderMaxBitrateBps;
    sw_30_cfg.width = 1920;
    sw_30_cfg.height = 1080;
    std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> sw_mfts;

    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (hardware) return false;
          Microsoft::WRL::ComPtr<MockH264Transform> next;
          next.Attach(new MockH264Transform(sw_30_cfg));
          sw_mfts.push_back(next);
          *out = next;
          return true;
        };

    QualityPreference pref;
    pref.max_height = 0;
    pref.max_fps = 0;
    pref.max_bitrate_bps = 0;
    SetMfH264QualityPreferenceForSession("sw-stepdown-60-to-30", pref);

    MfH264Encoder enc(/*prefer_hardware=*/false, "sw-stepdown-60-to-30");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(1920, 1080);
    codec.startBitrate = 25'000;
    codec.maxBitrate = 50'000;
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(sw_mfts.size(), 2u);
    EXPECT_EQ(sw_mfts[0]->shutdown_calls(), 1);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, 30);

    auto frame_buf = webrtc::I420Buffer::Create(1920, 1080);
    webrtc::I420Buffer::SetBlack(frame_buf.get());
    webrtc::VideoEncoder::RateControlParameters bump;
    ASSERT_TRUE(bump.bitrate.SetBitrate(0, 0, 50'000'000));
    bump.framerate_fps = 60.0;
    enc.SetRates(bump);

    webrtc::VideoFrame f = webrtc::VideoFrame::Builder()
                               .set_video_frame_buffer(frame_buf)
                               .set_timestamp_us(100'000)
                               .set_rtp_timestamp(0)
                               .build();
    ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_EQ(sw_mfts.size(), 2u);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, 30);
    EXPECT_GT(cb.frames.load(), 0);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }
}

TEST_F(MfH264EncoderTest,
       D3d11HighFpsFailureStepsDownTo60FpsBeforeResolutionOrSoftware) {
  // Subcase A: 4K@240 D3D11 failure where CPU HW rejects 240fps must step down
  // to 4K@60 CPU HW (preserving 4K and hardware without global blacklist).
  {
    Microsoft::WRL::ComPtr<ID3D11Device> device;
    Microsoft::WRL::ComPtr<ID3D11DeviceContext> ctx;
    Microsoft::WRL::ComPtr<ID3D11Texture2D> tex;
    if (!CreateTestD3D11DeviceAndTexture(3840, 2160, &device, &ctx, &tex)) {
      GTEST_SKIP() << "no D3D11 device available";
    }

    MockH264Transform::Config d3d_240_cfg{};
    d3d_240_cfg.async = false;
    d3d_240_cfg.d3d11_aware = true;
    d3d_240_cfg.gpu_process_input_hr = E_FAIL;
    d3d_240_cfg.width = 3840;
    d3d_240_cfg.height = 2160;

    MockH264Transform::Config cpu_60_cfg{};
    cpu_60_cfg.async = false;
    cpu_60_cfg.d3d11_aware = false;
    cpu_60_cfg.max_fps = 60;
    cpu_60_cfg.width = 3840;
    cpu_60_cfg.height = 2160;

    std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->allow_d3d11_video_processor_stub_for_test = true;
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) return false;
          Microsoft::WRL::ComPtr<MockH264Transform> next;
          // 1st: init CPU 4K@240; 2nd: D3D11 4K@240 (fails GPU ProcessInput);
          // 3rd+: CPU HW capped at <=60fps (rejects 240, succeeds 4K@60).
          const MockH264Transform::Config& cfg =
              hw_mfts.size() < 2 ? d3d_240_cfg : cpu_60_cfg;
          next.Attach(new MockH264Transform(cfg));
          hw_mfts.push_back(next);
          *out = next;
          return true;
        };

    const bool hw_allowed_before =
        MfH264Encoder::IsHardwareEncoderAllowedForProcess();
    QualityPreference pref;
    pref.max_height = 0;
    pref.max_fps = 0;
    pref.max_bitrate_bps = 0;
    SetMfH264QualityPreferenceForSession("d3d11-4k240-stepdown-60", pref);

    MfH264Encoder enc(/*prefer_hardware=*/true, "d3d11-4k240-stepdown-60");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(3840, 2160);
    codec.startBitrate = 90'000;
    codec.maxBitrate = 100'000;
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);

    auto d3d_buf = webrtc::make_ref_counted<TestD3D11TextureBuffer>(
        device, ctx, tex, 3840, 2160, 0);
    webrtc::VideoFrame f = webrtc::VideoFrame::Builder()
                               .set_video_frame_buffer(d3d_buf)
                               .set_timestamp_us(100'000)
                               .set_rtp_timestamp(9'000)
                               .build();
    ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_EQ(hw_mfts.size(), 4u);
    // Dying transforms must never receive MFT_MESSAGE_SET_D3D_MANAGER(0), which
    // triggers 0xc0000374 heap corruption on IvyBridge mfx_mft_h264ve_64.dll.
    EXPECT_EQ(hw_mfts[1]->set_d3d_manager_zero_calls(), 0);
    EXPECT_EQ(hw_mfts[1]->shutdown_calls(), 1);
    EXPECT_EQ(hw_mfts[2]->shutdown_calls(), 1);
    const MfH264RuntimeDiagnostics diag = enc.GetRuntimeDiagnostics();
    EXPECT_TRUE(diag.hardware);
    EXPECT_EQ(diag.width, 3840);
    EXPECT_EQ(diag.height, 2160);
    EXPECT_EQ(diag.fps, 60);
    EXPECT_FALSE(enc.d3d11_zero_copy_active());
    EXPECT_FALSE(enc.hardware_disqualified());
    EXPECT_EQ(MfH264Encoder::IsHardwareEncoderAllowedForProcess(),
              hw_allowed_before);
    EXPECT_GT(hw_mfts[3]->cpu_inputs(), 0);
    EXPECT_GT(cb.frames.load(), 0);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }

  // Subcase B: 1080p@240 D3D11 failure where CPU HW rejects 240fps must step
  // down to 1080p@60 CPU HW rather than dropping directly to software.
  {
    Microsoft::WRL::ComPtr<ID3D11Device> device;
    Microsoft::WRL::ComPtr<ID3D11DeviceContext> ctx;
    Microsoft::WRL::ComPtr<ID3D11Texture2D> tex;
    if (!CreateTestD3D11DeviceAndTexture(1920, 1080, &device, &ctx, &tex)) {
      GTEST_SKIP() << "no D3D11 device available";
    }

    MockH264Transform::Config d3d_240_cfg{};
    d3d_240_cfg.async = false;
    d3d_240_cfg.d3d11_aware = true;
    d3d_240_cfg.gpu_process_input_hr = E_FAIL;
    d3d_240_cfg.width = 1920;
    d3d_240_cfg.height = 1080;

    MockH264Transform::Config cpu_60_cfg{};
    cpu_60_cfg.async = false;
    cpu_60_cfg.d3d11_aware = false;
    cpu_60_cfg.max_fps = 60;
    cpu_60_cfg.width = 1920;
    cpu_60_cfg.height = 1080;

    MockH264Transform::Config sw_cfg{};
    sw_cfg.async = false;
    sw_cfg.d3d11_aware = false;
    sw_cfg.width = 1920;
    sw_cfg.height = 1080;
    Microsoft::WRL::ComPtr<MockH264Transform> sw_mft;
    sw_mft.Attach(new MockH264Transform(sw_cfg));

    std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->allow_d3d11_video_processor_stub_for_test = true;
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) {
            *out = sw_mft;
            return true;
          }
          Microsoft::WRL::ComPtr<MockH264Transform> next;
          const MockH264Transform::Config& cfg =
              hw_mfts.size() < 2 ? d3d_240_cfg : cpu_60_cfg;
          next.Attach(new MockH264Transform(cfg));
          hw_mfts.push_back(next);
          *out = next;
          return true;
        };

    const bool hw_allowed_before =
        MfH264Encoder::IsHardwareEncoderAllowedForProcess();
    QualityPreference pref;
    pref.max_height = 0;
    pref.max_fps = 0;
    pref.max_bitrate_bps = 0;
    SetMfH264QualityPreferenceForSession("d3d11-1080p240-stepdown-60", pref);

    MfH264Encoder enc(/*prefer_hardware=*/true, "d3d11-1080p240-stepdown-60");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(1920, 1080);
    codec.startBitrate = 25'000;
    codec.maxBitrate = 100'000;
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);

    auto d3d_buf = webrtc::make_ref_counted<TestD3D11TextureBuffer>(
        device, ctx, tex, 1920, 1080, 0);
    webrtc::VideoFrame f = webrtc::VideoFrame::Builder()
                               .set_video_frame_buffer(d3d_buf)
                               .set_timestamp_us(100'000)
                               .set_rtp_timestamp(9'000)
                               .build();
    ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_EQ(hw_mfts.size(), 4u);
    const MfH264RuntimeDiagnostics diag = enc.GetRuntimeDiagnostics();
    EXPECT_TRUE(diag.hardware);
    EXPECT_EQ(diag.fps, 60);
    EXPECT_EQ(sw_mft->cpu_inputs(), 0);
    EXPECT_FALSE(enc.hardware_disqualified());
    EXPECT_EQ(MfH264Encoder::IsHardwareEncoderAllowedForProcess(),
              hw_allowed_before);
    EXPECT_GT(hw_mfts[3]->cpu_inputs(), 0);
    EXPECT_GT(cb.frames.load(), 0);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }
}

TEST_F(MfH264EncoderTest,
       HardwareRetries50MbpsOnlyWhenSetOutputTypeRejectsHighBitrate) {
  // Subcase A: hardware MFT rejecting >50 Mbps retries 182.8 -> 50 Mbps on
  // the same MFT instance and encodes cleanly.
  {
    MockH264Transform::Config hw_cfg{};
    hw_cfg.async = false;
    hw_cfg.d3d11_aware = false;
    hw_cfg.max_bitrate_bps = kHardwareFallbackSafeBitrateBps;
    hw_cfg.width = 1920;
    hw_cfg.height = 1080;

    std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) return false;
          Microsoft::WRL::ComPtr<MockH264Transform> next;
          next.Attach(new MockH264Transform(hw_cfg));
          hw_mfts.push_back(next);
          *out = next;
          return true;
        };

    QualityPreference pref;
    pref.max_height = 0;
    pref.max_fps = 60;
    pref.max_bitrate_bps = 0;
    SetMfH264QualityPreferenceForSession("hw-retry-50mbps", pref);

    MfH264Encoder enc(/*prefer_hardware=*/true, "hw-retry-50mbps");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(1920, 1080);
    codec.startBitrate = 182'800;
    codec.maxBitrate = 200'000;
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);

    ASSERT_EQ(hw_mfts.size(), 1u);
    const std::vector<uint32_t> expected_sequence = {
        kMaxViewerVideoBitrateBps, kHardwareFallbackSafeBitrateBps};
    EXPECT_EQ(hw_mfts[0]->set_output_bitrates(), expected_sequence);
    EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().bitrate_bps,
              kHardwareFallbackSafeBitrateBps);

    auto frame_buf = webrtc::I420Buffer::Create(1920, 1080);
    webrtc::I420Buffer::SetBlack(frame_buf.get());
    webrtc::VideoFrame f = webrtc::VideoFrame::Builder()
                               .set_video_frame_buffer(frame_buf)
                               .set_timestamp_us(100'000)
                               .set_rtp_timestamp(0)
                               .build();
    ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_EQ(cb.frames.load(), 1);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }

  // Subcase B: capable hardware MFT accepting kMaxViewerVideoBitrateBps (80 Mbps)
  // never throttles to 50 Mbps and issues only the clamped ceiling SetOutputType
  // request for an initial 182.8 Mbps codec request.
  {
    MockH264Transform::Config hw_cfg{};
    hw_cfg.async = false;
    hw_cfg.d3d11_aware = false;
    hw_cfg.max_bitrate_bps = 0;
    hw_cfg.width = 1920;
    hw_cfg.height = 1080;

    std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) return false;
          Microsoft::WRL::ComPtr<MockH264Transform> next;
          next.Attach(new MockH264Transform(hw_cfg));
          hw_mfts.push_back(next);
          *out = next;
          return true;
        };

    QualityPreference pref;
    pref.max_height = 0;
    pref.max_fps = 60;
    pref.max_bitrate_bps = 0;
    SetMfH264QualityPreferenceForSession("hw-keep-182mbps", pref);

    MfH264Encoder enc(/*prefer_hardware=*/true, "hw-keep-182mbps");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(1920, 1080);
    codec.startBitrate = 182'800;
    codec.maxBitrate = 200'000;
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);

    ASSERT_EQ(hw_mfts.size(), 1u);
    const std::vector<uint32_t> expected_sequence = {kMaxViewerVideoBitrateBps};
    EXPECT_EQ(hw_mfts[0]->set_output_bitrates(), expected_sequence);
    EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().bitrate_bps,
              kMaxViewerVideoBitrateBps);

    auto frame_buf = webrtc::I420Buffer::Create(1920, 1080);
    webrtc::I420Buffer::SetBlack(frame_buf.get());
    webrtc::VideoFrame f = webrtc::VideoFrame::Builder()
                               .set_video_frame_buffer(frame_buf)
                               .set_timestamp_us(100'000)
                               .set_rtp_timestamp(0)
                               .build();
    ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_EQ(cb.frames.load(), 1);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }
}

TEST_F(MfH264EncoderTest,
       HealthyAsyncReconfigureDrainsBeforeEndStreamingAndShutdownWithoutUnbind) {
  auto run_subcase = [&](bool suppress_drain_complete,
                         bool flood_need_input_events,
                         bool queue_trailing_event_and_output,
                         const char* session_id) {
    MockH264Transform::Config first_cfg{};
    first_cfg.async = true;
    first_cfg.d3d11_aware = false;
    first_cfg.track_codec_api = true;
    first_cfg.withhold_have_output = queue_trailing_event_and_output;
    first_cfg.suppress_drain_complete = suppress_drain_complete;
    first_cfg.flood_need_input_events = flood_need_input_events;
    first_cfg.queue_output_before_drain_complete =
        queue_trailing_event_and_output;
    first_cfg.queue_event_after_drain_complete = queue_trailing_event_and_output;
    first_cfg.width = 1920;
    first_cfg.height = 1080;

    MockH264Transform::Config next_cfg{};
    next_cfg.async = true;
    next_cfg.d3d11_aware = false;
    next_cfg.track_codec_api = true;
    next_cfg.width = 1920;
    next_cfg.height = 1080;

    std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) return false;
          Microsoft::WRL::ComPtr<MockH264Transform> next;
          next.Attach(new MockH264Transform(
              hw_mfts.empty() ? first_cfg : next_cfg));
          hw_mfts.push_back(next);
          *out = next;
          return true;
        };

    QualityPreference pref;
    pref.max_height = 0;
    pref.max_fps = 60;
    pref.max_bitrate_bps = 0;
    SetMfH264QualityPreferenceForSession(session_id, pref);

    MfH264Encoder enc(/*prefer_hardware=*/true, session_id);
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(2560, 1440);
    codec.startBitrate = 6'500;
    codec.maxBitrate = 20'000;
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(hw_mfts.size(), 1u);

    auto frame_buf = webrtc::I420Buffer::Create(2560, 1440);
    webrtc::I420Buffer::SetBlack(frame_buf.get());
    webrtc::VideoFrame f1 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(frame_buf)
                                .set_timestamp_us(100'000)
                                .set_rtp_timestamp(9'000)
                                .build();
    ASSERT_EQ(enc.Encode(f1, nullptr), WEBRTC_VIDEO_CODEC_OK);
    if (queue_trailing_event_and_output) {
      // Hold f1 in pending_ until Reconfigure()'s COMMAND_DRAIN produces it.
      EXPECT_EQ(cb.frames.load(), 0);
    }

    // Bump rate to trigger resolution Reconfigure() (1080p30 -> 1440p60).
    webrtc::VideoEncoder::RateControlParameters bump;
    ASSERT_TRUE(bump.bitrate.SetBitrate(0, 0, 14'000'000));
    bump.framerate_fps = 60.0;
    enc.SetRates(bump);

    webrtc::VideoFrame f2 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(frame_buf)
                                .set_timestamp_us(133'333)
                                .set_rtp_timestamp(12'000)
                                .build();
    const auto reconfigure_start = std::chrono::steady_clock::now();
    ASSERT_EQ(enc.Encode(f2, nullptr), WEBRTC_VIDEO_CODEC_OK);
    const auto reconfigure_elapsed =
        std::chrono::steady_clock::now() - reconfigure_start;
    ASSERT_EQ(hw_mfts.size(), 2u);
    EXPECT_LT(reconfigure_elapsed, std::chrono::milliseconds(2'000));

    const auto& msgs = hw_mfts[0]->process_messages();
    ASSERT_GE(msgs.size(), 3u);
    const size_t n = msgs.size();
    EXPECT_EQ(msgs[n - 3], MFT_MESSAGE_NOTIFY_END_OF_STREAM);
    EXPECT_EQ(msgs[n - 2], MFT_MESSAGE_COMMAND_DRAIN);
    EXPECT_EQ(msgs[n - 1], MFT_MESSAGE_NOTIFY_END_STREAMING);
    EXPECT_EQ(hw_mfts[0]->set_d3d_manager_zero_calls(), 0);
    EXPECT_TRUE(hw_mfts[0]->drained_before_destruction());
    EXPECT_EQ(hw_mfts[0]->shutdown_calls(), 1);
    EXPECT_EQ(hw_mfts[0]->process_messages_at_shutdown(), n);
    // Only test ref + dying + transform_ + shutdown remain when Shutdown() runs
    // (codec_api_ and event_generator_ were already Reset() beforehand).
    EXPECT_EQ(hw_mfts[0]->refs_at_shutdown(), 4u);
    EXPECT_EQ(hw_mfts[0]->ref_count(), 1u);
    if (flood_need_input_events) {
      EXPECT_GT(hw_mfts[0]->flooded_events_returned(), 0);
    }
    if (queue_trailing_event_and_output) {
      // Stopped polling at METransformDrainComplete without searching trailing
      // events, while still consuming the HaveOutput that arrived before it.
      EXPECT_EQ(hw_mfts[0]->remaining_events_at_shutdown(), 1u);
      EXPECT_EQ(cb.frames.load(), 2);
    }

    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_EQ(hw_mfts[1]->shutdown_calls(), 1);
    EXPECT_EQ(hw_mfts[1]->set_d3d_manager_zero_calls(), 0);
    EXPECT_EQ(hw_mfts[1]->ref_count(), 1u);
  };

  run_subcase(/*suppress_drain_complete=*/false,
              /*flood_need_input_events=*/false,
              /*queue_trailing_event_and_output=*/true,
              "async-reconfigure-drain-ok");
  run_subcase(/*suppress_drain_complete=*/true,
              /*flood_need_input_events=*/false,
              /*queue_trailing_event_and_output=*/false,
              "async-reconfigure-drain-bounded-timeout");
  run_subcase(/*suppress_drain_complete=*/true,
              /*flood_need_input_events=*/true,
              /*queue_trailing_event_and_output=*/false,
              "async-reconfigure-drain-flooded-events-deadline");
}

TEST_F(MfH264EncoderTest,
       ReconfigureDrainStreamChangeReleasesOldMftBeforeD3dResetWithoutNestedShutdown) {
  // CPU-mode hardware MFT subcase (always runs even without D3D11 hardware).
  {
    MockH264Transform::Config first_cfg{};
    first_cfg.async = true;
    first_cfg.d3d11_aware = false;
    first_cfg.track_codec_api = true;
    first_cfg.stream_change_on_drain_output = true;
    first_cfg.width = 1920;
    first_cfg.height = 1080;

    MockH264Transform::Config next_cfg{};
    next_cfg.async = true;
    next_cfg.d3d11_aware = false;
    next_cfg.track_codec_api = true;
    next_cfg.width = 1920;
    next_cfg.height = 1080;

    std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;
    bool reactivated_after_clean_teardown = false;
    bool saw_unexpected_software_fallback = false;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) {
            saw_unexpected_software_fallback = true;
            return false;
          }
          if (hw_mfts.size() == 1u) {
            reactivated_after_clean_teardown =
                hw_mfts[0]->shutdown_calls() == 1 &&
                hw_mfts[0]->ref_count() == 1u;
          }
          Microsoft::WRL::ComPtr<MockH264Transform> next;
          next.Attach(new MockH264Transform(
              hw_mfts.empty() ? first_cfg : next_cfg));
          hw_mfts.push_back(next);
          *out = next;
          return true;
        };

    QualityPreference pref;
    pref.max_height = 0;
    pref.max_fps = 60;
    pref.max_bitrate_bps = 0;
    SetMfH264QualityPreferenceForSession("reconfigure-drain-stream-change-cpu",
                                         pref);

    MfH264Encoder enc(/*prefer_hardware=*/true,
                      "reconfigure-drain-stream-change-cpu");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(2560, 1440);
    codec.startBitrate = 6'500;
    codec.maxBitrate = 20'000;
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(hw_mfts.size(), 1u);

    auto frame_buf = webrtc::I420Buffer::Create(2560, 1440);
    webrtc::I420Buffer::SetBlack(frame_buf.get());
    webrtc::VideoFrame f1 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(frame_buf)
                                .set_timestamp_us(100'000)
                                .set_rtp_timestamp(9'000)
                                .build();
    ASSERT_EQ(enc.Encode(f1, nullptr), WEBRTC_VIDEO_CODEC_OK);

    webrtc::VideoEncoder::RateControlParameters bump;
    ASSERT_TRUE(bump.bitrate.SetBitrate(0, 0, 14'000'000));
    bump.framerate_fps = 60.0;
    enc.SetRates(bump);

    webrtc::VideoFrame f2 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(frame_buf)
                                .set_timestamp_us(133'333)
                                .set_rtp_timestamp(12'000)
                                .build();
    ASSERT_EQ(enc.Encode(f2, nullptr), WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(hw_mfts.size(), 2u);
    EXPECT_FALSE(saw_unexpected_software_fallback);
    EXPECT_TRUE(reactivated_after_clean_teardown);
    EXPECT_EQ(hw_mfts[0]->shutdown_calls(), 1);
    EXPECT_EQ(hw_mfts[0]->set_d3d_manager_zero_calls(), 0);
    EXPECT_EQ(hw_mfts[0]->refs_at_shutdown(), 4u);
    EXPECT_EQ(hw_mfts[0]->ref_count(), 1u);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }

  Microsoft::WRL::ComPtr<ID3D11Device> device;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> ctx;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> tex;
  if (!CreateTestD3D11DeviceAndTexture(2560, 1440, &device, &ctx, &tex)) {
    GTEST_SKIP() << "no D3D11 device available";
  }

  MockH264Transform::Config d3d_cfg{};
  d3d_cfg.async = true;
  d3d_cfg.d3d11_aware = true;
  d3d_cfg.track_codec_api = true;
  d3d_cfg.stream_change_on_drain_output = true;
  d3d_cfg.width = 1920;
  d3d_cfg.height = 1080;

  MockH264Transform::Config next_cfg{};
  next_cfg.async = true;
  next_cfg.d3d11_aware = true;
  next_cfg.track_codec_api = true;
  next_cfg.width = 1920;
  next_cfg.height = 1080;

  std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;
  bool reactivated_after_d3d_reset_with_zero_old_refs = false;
  bool saw_unexpected_software_fallback = false;
  int act = 0;
  auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
  hooks->allow_d3d11_video_processor_stub_for_test = true;
  hooks->activate_transform =
      [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
        if (!hardware) {
          saw_unexpected_software_fallback = true;
          return false;
        }
        ++act;
        if (act == 3 && hw_mfts.size() >= 2u) {
          // On Reconfigure(), the dying D3D11 MFT (hw_mfts[1]) must already
          // have run Shutdown() once and dropped every encoder COM ref before
          // ResetD3D11PipelineLocked() and reactivation of hw_mfts[2].
          reactivated_after_d3d_reset_with_zero_old_refs =
              hw_mfts[1]->shutdown_calls() == 1 &&
              hw_mfts[1]->ref_count() == 1u;
        }
        Microsoft::WRL::ComPtr<MockH264Transform> next;
        next.Attach(new MockH264Transform(act == 2 ? d3d_cfg : next_cfg));
        hw_mfts.push_back(next);
        *out = next;
        return true;
      };

  QualityPreference pref;
  pref.max_height = 0;
  pref.max_fps = 60;
  pref.max_bitrate_bps = 0;
  SetMfH264QualityPreferenceForSession("reconfigure-drain-stream-change-d3d11",
                                       pref);

  MfH264Encoder enc(/*prefer_hardware=*/true,
                    "reconfigure-drain-stream-change-d3d11");
  enc.SetTestHooksForTest(hooks);
  RecordingCallback cb;
  ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
  webrtc::VideoCodec codec = MakeTestH264Codec(2560, 1440);
  codec.startBitrate = 6'500;
  codec.maxBitrate = 20'000;
  ASSERT_EQ(enc.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(hw_mfts.size(), 1u);

  auto d3d_buf = webrtc::make_ref_counted<TestD3D11TextureBuffer>(
      device, ctx, tex, 2560, 1440, 0);
  webrtc::VideoFrame f1 = webrtc::VideoFrame::Builder()
                              .set_video_frame_buffer(d3d_buf)
                              .set_timestamp_us(100'000)
                              .set_rtp_timestamp(9'000)
                              .build();
  ASSERT_EQ(enc.Encode(f1, nullptr), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(hw_mfts.size(), 2u);
  EXPECT_TRUE(enc.d3d11_zero_copy_active());

  webrtc::VideoEncoder::RateControlParameters bump;
  ASSERT_TRUE(bump.bitrate.SetBitrate(0, 0, 14'000'000));
  bump.framerate_fps = 60.0;
  enc.SetRates(bump);

  webrtc::VideoFrame f2 = webrtc::VideoFrame::Builder()
                              .set_video_frame_buffer(d3d_buf)
                              .set_timestamp_us(133'333)
                              .set_rtp_timestamp(12'000)
                              .build();
  ASSERT_EQ(enc.Encode(f2, nullptr), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(hw_mfts.size(), 3u);
  EXPECT_FALSE(saw_unexpected_software_fallback);
  EXPECT_TRUE(reactivated_after_d3d_reset_with_zero_old_refs);
  EXPECT_EQ(hw_mfts[1]->shutdown_calls(), 1);
  EXPECT_EQ(hw_mfts[1]->set_d3d_manager_zero_calls(), 0);
  EXPECT_EQ(hw_mfts[1]->refs_at_shutdown(), 4u);
  EXPECT_EQ(hw_mfts[1]->ref_count(), 1u);
  EXPECT_EQ(hw_mfts[2]->gpu_inputs(), 1);
  EXPECT_TRUE(enc.d3d11_zero_copy_active());

  EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(hw_mfts[2]->shutdown_calls(), 1);
  EXPECT_EQ(hw_mfts[2]->set_d3d_manager_zero_calls(), 0);
  EXPECT_EQ(hw_mfts[2]->ref_count(), 1u);
}

TEST_F(MfH264EncoderTest,
       ErroredAsyncFailurePathFlushesWithoutEndOfStreamOrDrain) {
  MockH264Transform::Config hw_cfg{};
  hw_cfg.async = true;
  hw_cfg.d3d11_aware = false;
  hw_cfg.track_codec_api = true;
  hw_cfg.emit_me_error_after_first_input = true;
  hw_cfg.next_event_error_hr = E_FAIL;

  MockH264Transform::Config sw_cfg{};
  sw_cfg.async = false;
  sw_cfg.d3d11_aware = false;

  std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;
  Microsoft::WRL::ComPtr<MockH264Transform> sw_mft;
  auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
  hooks->activate_transform =
      [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
        if (hardware) {
          Microsoft::WRL::ComPtr<MockH264Transform> next;
          next.Attach(new MockH264Transform(hw_cfg));
          hw_mfts.push_back(next);
          *out = next;
          return true;
        }
        sw_mft.Attach(new MockH264Transform(sw_cfg));
        *out = sw_mft;
        return true;
      };

  MfH264Encoder enc(/*prefer_hardware=*/true, "errored-async-flush-no-eos");
  enc.SetTestHooksForTest(hooks);
  RecordingCallback cb;
  ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
  webrtc::VideoCodec codec = MakeTestH264Codec(640, 360);
  ASSERT_EQ(enc.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(hw_mfts.size(), 1u);

  auto frame_buf = webrtc::I420Buffer::Create(640, 360);
  webrtc::I420Buffer::SetBlack(frame_buf.get());
  webrtc::VideoFrame f = webrtc::VideoFrame::Builder()
                             .set_video_frame_buffer(frame_buf)
                             .set_timestamp_us(100'000)
                             .set_rtp_timestamp(9'000)
                             .build();
  ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_TRUE(sw_mft);

  const auto& msgs = hw_mfts[0]->process_messages();
  ASSERT_GE(msgs.size(), 2u);
  const size_t n = msgs.size();
  EXPECT_EQ(msgs[n - 2], MFT_MESSAGE_COMMAND_FLUSH);
  EXPECT_EQ(msgs[n - 1], MFT_MESSAGE_NOTIFY_END_STREAMING);
  for (MFT_MESSAGE_TYPE msg : msgs) {
    EXPECT_NE(msg, MFT_MESSAGE_NOTIFY_END_OF_STREAM);
    EXPECT_NE(msg, MFT_MESSAGE_COMMAND_DRAIN);
  }
  EXPECT_FALSE(hw_mfts[0]->drained_before_destruction());
  EXPECT_EQ(hw_mfts[0]->set_d3d_manager_zero_calls(), 0);
  EXPECT_EQ(hw_mfts[0]->shutdown_calls(), 1);
  EXPECT_EQ(hw_mfts[0]->process_messages_at_shutdown(), n);
  EXPECT_EQ(hw_mfts[0]->refs_at_shutdown(), 4u);
  EXPECT_EQ(hw_mfts[0]->ref_count(), 1u);

  EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
}

TEST_F(MfH264EncoderTest,
       SameResolutionFpsChangesUpdateInPlaceAndScaleMeanBitrateWithoutReconfigure) {
  MockH264Transform::Config hw_cfg{};
  hw_cfg.async = false;
  hw_cfg.d3d11_aware = false;
  hw_cfg.track_codec_api = true;
  hw_cfg.width = 2560;
  hw_cfg.height = 1440;

  std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;
  auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
  hooks->activate_transform =
      [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
        if (!hardware) return false;
        Microsoft::WRL::ComPtr<MockH264Transform> next;
        next.Attach(new MockH264Transform(hw_cfg));
        hw_mfts.push_back(next);
        *out = next;
        return true;
      };

  QualityPreference pref;
  pref.max_height = 1080;
  pref.max_fps = 0;
  pref.max_bitrate_bps = 0;
  SetMfH264QualityPreferenceForSession("same-res-dynamic-fps", pref);

  MfH264Encoder enc(/*prefer_hardware=*/true, "same-res-dynamic-fps");
  enc.SetTestHooksForTest(hooks);
  RecordingCallback cb;
  ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
  webrtc::VideoCodec codec = MakeTestH264Codec(2560, 1440);
  codec.startBitrate = 6'000;
  codec.maxBitrate = 30'000;
  ASSERT_EQ(enc.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(hw_mfts.size(), 1u);
  EXPECT_EQ(enc.GetRuntimeDiagnostics().width, 1920);
  EXPECT_EQ(enc.GetRuntimeDiagnostics().height, 1080);
  EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, 30);

  auto frame_buf = webrtc::I420Buffer::Create(2560, 1440);
  webrtc::I420Buffer::SetBlack(frame_buf.get());
  int64_t ts_us = 100'000;
  auto encode_next = [&](uint32_t target_bps, int expected_fps,
                         uint32_t expected_scaled_mean_bps) {
    webrtc::VideoEncoder::RateControlParameters params;
    ASSERT_TRUE(params.bitrate.SetBitrate(0, 0, target_bps));
    params.framerate_fps = static_cast<double>(expected_fps);
    enc.SetRates(params);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, expected_fps);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().bitrate_bps, target_bps);
    ASSERT_FALSE(hw_mfts[0]->gop_size_values().empty());
    EXPECT_EQ(hw_mfts[0]->gop_size_values().back(),
              static_cast<uint32_t>(expected_fps * 2));
    ASSERT_FALSE(hw_mfts[0]->mean_bitrate_values().empty());
    EXPECT_EQ(hw_mfts[0]->mean_bitrate_values().back(),
              expected_scaled_mean_bps);

    ts_us += 50'000;
    webrtc::VideoFrame f = webrtc::VideoFrame::Builder()
                               .set_video_frame_buffer(frame_buf)
                               .set_timestamp_us(ts_us)
                               .set_rtp_timestamp(static_cast<uint32_t>(ts_us))
                               .build();
    ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
  };

  // 1080p30 -> 1080p60 -> 1080p120 -> 1080p240 -> 1080p240 rate bump: zero rebuilds.
  encode_next(9'000'000u, 60, 4'500'000u);
  encode_next(13'000'000u, 120, 3'250'000u);
  encode_next(18'000'000u, 240, 2'250'000u);
  encode_next(24'000'000u, 240, 3'000'000u);
  EXPECT_EQ(hw_mfts.size(), 1u);

  // Step 1080p240 -> 1080p60 via ApplyQualityPreference in-place as well.
  pref.max_fps = 60;
  pref.max_height = 1080;
  SetMfH264QualityPreferenceForSession("same-res-dynamic-fps", pref);
  EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, 60);
  EXPECT_EQ(enc.GetRuntimeDiagnostics().bitrate_bps, 24'000'000u);
  EXPECT_EQ(hw_mfts[0]->gop_size_values().back(), 120u);
  EXPECT_EQ(hw_mfts[0]->mean_bitrate_values().back(), 12'000'000u);
  ts_us += 50'000;
  webrtc::VideoFrame f_back =
      webrtc::VideoFrame::Builder()
          .set_video_frame_buffer(frame_buf)
          .set_timestamp_us(ts_us)
          .set_rtp_timestamp(static_cast<uint32_t>(ts_us))
          .build();
  ASSERT_EQ(enc.Encode(f_back, nullptr), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(hw_mfts.size(), 1u);
  EXPECT_EQ(cb.frames.load(), 5);

  // Changing resolution (1080p60 -> 1440p60) must still trigger Reconfigure()
  // and reset configured_mft_fps_ to 60 so rate-only updates are unscaled.
  pref.max_height = 0;
  SetMfH264QualityPreferenceForSession("same-res-dynamic-fps", pref);
  ts_us += 50'000;
  webrtc::VideoFrame f_res =
      webrtc::VideoFrame::Builder()
          .set_video_frame_buffer(frame_buf)
          .set_timestamp_us(ts_us)
          .set_rtp_timestamp(static_cast<uint32_t>(ts_us))
          .build();
  ASSERT_EQ(enc.Encode(f_res, nullptr), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(hw_mfts.size(), 2u);
  EXPECT_EQ(hw_mfts[0]->shutdown_calls(), 1);
  EXPECT_EQ(enc.GetRuntimeDiagnostics().width, 2560);
  EXPECT_EQ(enc.GetRuntimeDiagnostics().height, 1440);
  EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, 60);

  webrtc::VideoEncoder::RateControlParameters same_res;
  ASSERT_TRUE(same_res.bitrate.SetBitrate(0, 0, 20'000'000));
  same_res.framerate_fps = 60.0;
  enc.SetRates(same_res);
  EXPECT_EQ(hw_mfts[1]->mean_bitrate_values().back(), 20'000'000u);
  EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
}

TEST_F(MfH264EncoderTest,
       LegacyIntelHardwareMftSkipsShutdownWhileModernAndSoftwareCallShutdown) {
  // Subcase A: Legacy Intel mfx_mft_h264ve_64.dll < 7.0 (e.g. 6.15.6.2 on
  // IvyBridge HD 4000) keeps its hardware transform alive across quality
  // preset changes, caps FPS <= 60, skips drain/EOS and IMFShutdown::Shutdown()
  // on Release, and sends FLUSH + END_STREAMING with clean refs.
  {
    MockH264Transform::Config hw_cfg{};
    hw_cfg.async = false;
    hw_cfg.d3d11_aware = false;
    hw_cfg.track_codec_api = true;

    std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->probe_intel_mfx_mft_major_version =
        []() -> std::optional<uint32_t> { return 6u; };
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) return false;
          Microsoft::WRL::ComPtr<MockH264Transform> next;
          next.Attach(new MockH264Transform(hw_cfg));
          hw_mfts.push_back(next);
          *out = next;
          return true;
        };

    QualityPreference pref;
    pref.max_height = 0;
    pref.max_fps = 30;
    pref.max_bitrate_bps = 0;
    SetMfH264QualityPreferenceForSession("legacy-intel-skip-shutdown", pref);

    MfH264Encoder enc(/*prefer_hardware=*/true, "legacy-intel-skip-shutdown");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(1600, 900);
    codec.startBitrate = 8'000;
    codec.maxBitrate = 20'000;
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);
    // 8 Mbps / 30 fps on 1600x900 genuinely starts at 900p30.
    EXPECT_EQ(enc.GetRuntimeDiagnostics().width, 1600);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().height, 900);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, 30);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().bitrate_bps, 8'000'000u);
    ASSERT_FALSE(hw_mfts[0]->gop_size_values().empty());
    ASSERT_FALSE(hw_mfts[0]->mean_bitrate_values().empty());

    auto frame_buf = webrtc::I420Buffer::Create(1600, 900);
    webrtc::I420Buffer::SetBlack(frame_buf.get());
    int64_t ts_us = 100'000;
    int prev_fps = 30;
    int expected_frames = 0;
    for (const auto& [max_h, max_fps, bitrate_bps, expected_fps,
                      expected_mean_bps] :
         std::vector<std::tuple<int, int, uint32_t, int, uint32_t>>{
             {720, 120, 10'000'000u, 60, 5'000'000u},
             {0, 30, 6'000'000u, 30, 6'000'000u},
             {720, 60, 8'000'000u, 60, 4'000'000u}}) {
      const size_t gop_before = hw_mfts[0]->gop_size_values().size();
      const size_t bitrate_before = hw_mfts[0]->mean_bitrate_values().size();
      pref.max_height = max_h;
      pref.max_fps = max_fps;
      pref.max_bitrate_bps = 0;
      SetMfH264QualityPreferenceForSession("legacy-intel-skip-shutdown", pref);
      webrtc::VideoEncoder::RateControlParameters bump;
      ASSERT_TRUE(bump.bitrate.SetBitrate(0, 0, static_cast<int>(bitrate_bps)));
      bump.framerate_fps = static_cast<double>(expected_fps);
      enc.SetRates(bump);
      if (expected_fps != prev_fps) {
        EXPECT_GT(hw_mfts[0]->gop_size_values().size(), gop_before);
      }
      EXPECT_EQ(hw_mfts[0]->gop_size_values().back(),
                static_cast<uint32_t>(expected_fps * 2));
      EXPECT_GT(hw_mfts[0]->mean_bitrate_values().size(), bitrate_before);
      EXPECT_EQ(hw_mfts[0]->mean_bitrate_values().back(), expected_mean_bps);
      webrtc::VideoFrame f = webrtc::VideoFrame::Builder()
                                 .set_video_frame_buffer(frame_buf)
                                 .set_timestamp_us(ts_us)
                                 .set_rtp_timestamp(static_cast<uint32_t>(ts_us))
                                 .build();
      ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
      ++expected_frames;
      EXPECT_EQ(hw_mfts.size(), 1u);
      EXPECT_EQ(enc.GetRuntimeDiagnostics().width, 1600);
      EXPECT_EQ(enc.GetRuntimeDiagnostics().height, 900);
      EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, expected_fps);
      EXPECT_EQ(enc.GetRuntimeDiagnostics().bitrate_bps, bitrate_bps);
      EXPECT_EQ(cb.frames.load(), expected_frames);
      prev_fps = expected_fps;
      ts_us += 50'000;
    }
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_EQ(hw_mfts[0]->shutdown_calls(), 0);
    const auto& msgs = hw_mfts[0]->process_messages();
    EXPECT_EQ(std::count(msgs.begin(), msgs.end(),
                         MFT_MESSAGE_NOTIFY_END_OF_STREAM),
              0);
    EXPECT_EQ(std::count(msgs.begin(), msgs.end(),
                         MFT_MESSAGE_COMMAND_DRAIN),
              0);
    EXPECT_GE(std::count(msgs.begin(), msgs.end(),
                         MFT_MESSAGE_COMMAND_FLUSH),
              1);
    ASSERT_FALSE(msgs.empty());
    EXPECT_EQ(msgs.back(), MFT_MESSAGE_NOTIFY_END_STREAMING);
    EXPECT_EQ(hw_mfts[0]->ref_count(), 1u);
  }

  // Subcase B: Modern Intel (>= 7.0, e.g. HD 4600 7.16.10.20) keeps
  // IMFShutdown::Shutdown() on both Reconfigure and Release.
  {
    MockH264Transform::Config hw_cfg{};
    hw_cfg.async = false;
    hw_cfg.d3d11_aware = false;

    std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->probe_intel_mfx_mft_major_version =
        []() -> std::optional<uint32_t> { return 7u; };
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) return false;
          Microsoft::WRL::ComPtr<MockH264Transform> next;
          next.Attach(new MockH264Transform(hw_cfg));
          hw_mfts.push_back(next);
          *out = next;
          return true;
        };

    QualityPreference pref;
    pref.max_height = 0;
    pref.max_fps = 60;
    pref.max_bitrate_bps = 0;
    SetMfH264QualityPreferenceForSession("modern-intel-call-shutdown", pref);

    MfH264Encoder enc(/*prefer_hardware=*/true, "modern-intel-call-shutdown");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(2560, 1440);
    codec.startBitrate = 6'000;
    codec.maxBitrate = 20'000;
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);

    webrtc::VideoEncoder::RateControlParameters bump;
    ASSERT_TRUE(bump.bitrate.SetBitrate(0, 0, 14'000'000));
    bump.framerate_fps = 60.0;
    enc.SetRates(bump);

    auto frame_buf = webrtc::I420Buffer::Create(2560, 1440);
    webrtc::I420Buffer::SetBlack(frame_buf.get());
    webrtc::VideoFrame f = webrtc::VideoFrame::Builder()
                               .set_video_frame_buffer(frame_buf)
                               .set_timestamp_us(100'000)
                               .set_rtp_timestamp(0)
                               .build();
    ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(hw_mfts.size(), 2u);
    EXPECT_EQ(hw_mfts[0]->shutdown_calls(), 1);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_EQ(hw_mfts[1]->shutdown_calls(), 1);
  }

  // Subcase C: Under legacy Intel major=6, fallback to software MFT skips
  // hardware Shutdown() while still calling Shutdown() on the software MFT.
  {
    MockH264Transform::Config hw_cfg{};
    hw_cfg.async = true;
    hw_cfg.d3d11_aware = false;
    hw_cfg.emit_me_error_after_first_input = true;
    hw_cfg.next_event_error_hr = E_FAIL;

    MockH264Transform::Config sw_cfg{};
    sw_cfg.async = false;
    sw_cfg.d3d11_aware = false;

    Microsoft::WRL::ComPtr<MockH264Transform> hw_mft;
    Microsoft::WRL::ComPtr<MockH264Transform> sw_mft;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->probe_intel_mfx_mft_major_version =
        []() -> std::optional<uint32_t> { return 6u; };
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (hardware) {
            if (hw_mft) return false;
            hw_mft.Attach(new MockH264Transform(hw_cfg));
            *out = hw_mft;
            return true;
          }
          sw_mft.Attach(new MockH264Transform(sw_cfg));
          *out = sw_mft;
          return true;
        };

    MfH264Encoder enc(/*prefer_hardware=*/true, "legacy-intel-sw-shutdown");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(1920, 1080);
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);

    auto frame_buf = webrtc::I420Buffer::Create(1920, 1080);
    webrtc::I420Buffer::SetBlack(frame_buf.get());
    webrtc::VideoFrame f = webrtc::VideoFrame::Builder()
                               .set_video_frame_buffer(frame_buf)
                               .set_timestamp_us(100'000)
                               .set_rtp_timestamp(0)
                               .build();
    ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
    ASSERT_TRUE(sw_mft);
    EXPECT_EQ(hw_mft->shutdown_calls(), 0);
    const auto& hw_msgs = hw_mft->process_messages();
    EXPECT_EQ(std::count(hw_msgs.begin(), hw_msgs.end(),
                         MFT_MESSAGE_NOTIFY_END_OF_STREAM),
              0);
    EXPECT_EQ(std::count(hw_msgs.begin(), hw_msgs.end(),
                         MFT_MESSAGE_COMMAND_DRAIN),
              0);
    EXPECT_FALSE(enc.GetRuntimeDiagnostics().hardware);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_EQ(sw_mft->shutdown_calls(), 1);
  }
}

TEST_F(MfH264EncoderTest,
       LegacyIntelHardwareMftInPlaceQualitySwitchesAndNoDrainOnSourceInit) {
  // Initial 120 fps request on legacy Intel (< 7.0) clamps to 60 fps and
  // selects 720p60 at 8 Mbps on a 1600x900 source.
  {
    MockH264Transform::Config hw_cfg{};
    hw_cfg.async = false;
    hw_cfg.d3d11_aware = false;
    hw_cfg.track_codec_api = true;

    std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->probe_intel_mfx_mft_major_version =
        []() -> std::optional<uint32_t> { return 6u; };
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) return false;
          Microsoft::WRL::ComPtr<MockH264Transform> next;
          next.Attach(new MockH264Transform(hw_cfg));
          hw_mfts.push_back(next);
          *out = next;
          return true;
        };

    QualityPreference pref;
    pref.max_height = 0;
    pref.max_fps = 120;
    pref.max_bitrate_bps = 0;
    SetMfH264QualityPreferenceForSession("legacy-intel-initial-cap", pref);

    MfH264Encoder enc(/*prefer_hardware=*/true, "legacy-intel-initial-cap");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(1600, 900);
    codec.startBitrate = 8'000;
    codec.maxBitrate = 20'000;
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().width, 1280);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().height, 720);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, 60);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().bitrate_bps, 8'000'000u);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }

  for (const bool d3d11_aware : {false, true}) {
    MockH264Transform::Config hw_cfg{};
    hw_cfg.async = false;
    hw_cfg.d3d11_aware = d3d11_aware;
    hw_cfg.track_codec_api = true;

    std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->probe_intel_mfx_mft_major_version =
        []() -> std::optional<uint32_t> { return 6u; };
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) return false;
          Microsoft::WRL::ComPtr<MockH264Transform> next;
          next.Attach(new MockH264Transform(hw_cfg));
          hw_mfts.push_back(next);
          *out = next;
          return true;
        };

    const std::string session_id =
        d3d11_aware ? "legacy-intel-d3d11-inplace" : "legacy-intel-cpu-inplace";
    QualityPreference pref;
    pref.max_height = 0;
    pref.max_fps = 30;
    pref.max_bitrate_bps = 0;
    SetMfH264QualityPreferenceForSession(session_id, pref);

    MfH264Encoder enc(/*prefer_hardware=*/true, session_id);
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(1600, 900);
    codec.startBitrate = 8'000;
    codec.maxBitrate = 20'000;
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);
    // 8 Mbps / 30 fps genuinely starts at 900p30.
    EXPECT_EQ(enc.GetRuntimeDiagnostics().width, 1600);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().height, 900);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, 30);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().bitrate_bps, 8'000'000u);

    auto frame_buf = webrtc::I420Buffer::Create(1600, 900);
    webrtc::I420Buffer::SetBlack(frame_buf.get());
    int64_t ts_us = 100'000;
    int prev_fps = 30;
    int expected_frames = 0;
    for (const auto& [max_h, max_fps, expected_fps, expected_mean_bps] :
         std::vector<std::tuple<int, int, int, uint32_t>>{
             {720, 120, 60, 4'000'000u},
             {0, 30, 30, 8'000'000u},
             {720, 60, 60, 4'000'000u},
             {720, 30, 30, 8'000'000u}}) {
      const size_t gop_before = hw_mfts[0]->gop_size_values().size();
      const size_t bitrate_before = hw_mfts[0]->mean_bitrate_values().size();
      pref.max_height = max_h;
      pref.max_fps = max_fps;
      SetMfH264QualityPreferenceForSession(session_id, pref);
      EXPECT_EQ(enc.GetRuntimeDiagnostics().width, 1600);
      EXPECT_EQ(enc.GetRuntimeDiagnostics().height, 900);
      EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, expected_fps);
      if (expected_fps != prev_fps) {
        EXPECT_GT(hw_mfts[0]->gop_size_values().size(), gop_before);
      }
      EXPECT_EQ(hw_mfts[0]->gop_size_values().back(),
                static_cast<uint32_t>(expected_fps * 2));
      EXPECT_GT(hw_mfts[0]->mean_bitrate_values().size(), bitrate_before);
      EXPECT_EQ(hw_mfts[0]->mean_bitrate_values().back(), expected_mean_bps);
      webrtc::VideoFrame f = webrtc::VideoFrame::Builder()
                                 .set_video_frame_buffer(frame_buf)
                                 .set_timestamp_us(ts_us)
                                 .set_rtp_timestamp(static_cast<uint32_t>(ts_us))
                                 .build();
      ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
      ++expected_frames;
      EXPECT_EQ(hw_mfts.size(), 1u);
      EXPECT_EQ(cb.frames.load(), expected_frames);
      prev_fps = expected_fps;
      ts_us += 50'000;
    }

    // Actual desktop source resolution change via InitEncode still recreates
    // the transform cleanly with FLUSH + END_STREAMING, zero DRAIN/Shutdown.
    webrtc::VideoCodec resized = MakeTestH264Codec(1920, 1080);
    resized.startBitrate = 8'000;
    resized.maxBitrate = 20'000;
    ASSERT_EQ(enc.InitEncode(
                  &resized,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(hw_mfts.size(), 2u);
    EXPECT_EQ(hw_mfts[0]->shutdown_calls(), 0);
    const auto& first_msgs = hw_mfts[0]->process_messages();
    EXPECT_EQ(std::count(first_msgs.begin(), first_msgs.end(),
                         MFT_MESSAGE_NOTIFY_END_OF_STREAM),
              0);
    EXPECT_EQ(std::count(first_msgs.begin(), first_msgs.end(),
                         MFT_MESSAGE_COMMAND_DRAIN),
              0);
    EXPECT_GE(std::count(first_msgs.begin(), first_msgs.end(),
                         MFT_MESSAGE_COMMAND_FLUSH),
              1);
    EXPECT_EQ(first_msgs.back(), MFT_MESSAGE_NOTIFY_END_STREAMING);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }
}

TEST_F(MfH264EncoderTest,
       PendingReconfigureDoesNotMutateActiveDimsOrScaleBitrateOnOldTransform) {
  // Modern Intel (>= 7.0): pending resolution switch must NOT overwrite active
  // dims/fps or push a re-scaled bitrate to the old transform; rapid switch
  // back to the active dims cancels reconfigure cleanly.
  {
    MockH264Transform::Config hw_cfg{};
    hw_cfg.async = false;
    hw_cfg.d3d11_aware = false;
    hw_cfg.track_codec_api = true;

    std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->probe_intel_mfx_mft_major_version =
        []() -> std::optional<uint32_t> { return 7u; };
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (!hardware) return false;
          Microsoft::WRL::ComPtr<MockH264Transform> next;
          next.Attach(new MockH264Transform(hw_cfg));
          hw_mfts.push_back(next);
          *out = next;
          return true;
        };

    QualityPreference pref;
    pref.max_height = 0;
    pref.max_fps = 30;
    pref.max_bitrate_bps = 0;
    SetMfH264QualityPreferenceForSession("modern-pending-reconfig", pref);

    MfH264Encoder enc(/*prefer_hardware=*/true, "modern-pending-reconfig");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(1600, 900);
    codec.startBitrate = 10'000;
    codec.maxBitrate = 20'000;
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(hw_mfts.size(), 1u);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().width, 1600);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().height, 900);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, 30);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().bitrate_bps, 10'000'000u);
    const size_t bitrate_writes_before =
        hw_mfts[0]->mean_bitrate_values().size();

    pref.max_height = 720;
    pref.max_fps = 120;
    SetMfH264QualityPreferenceForSession("modern-pending-reconfig", pref);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().width, 1600);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().height, 900);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, 30);
    EXPECT_TRUE(enc.GetRuntimeDiagnostics().reconfigure_pending);
    EXPECT_EQ(hw_mfts[0]->mean_bitrate_values().size(), bitrate_writes_before);

    // Rapid switch back to active 900p30 cancels pending reconfigure cleanly.
    pref.max_height = 0;
    pref.max_fps = 30;
    SetMfH264QualityPreferenceForSession("modern-pending-reconfig", pref);
    EXPECT_FALSE(enc.GetRuntimeDiagnostics().reconfigure_pending);
    auto frame_buf = webrtc::I420Buffer::Create(1600, 900);
    webrtc::I420Buffer::SetBlack(frame_buf.get());
    webrtc::VideoFrame f1 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(frame_buf)
                                .set_timestamp_us(100'000)
                                .set_rtp_timestamp(0)
                                .build();
    ASSERT_EQ(enc.Encode(f1, nullptr), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_EQ(hw_mfts.size(), 1u);

    // Genuine switch to 720p120 then Encode() rebuilds cleanly.
    pref.max_height = 720;
    pref.max_fps = 120;
    SetMfH264QualityPreferenceForSession("modern-pending-reconfig", pref);
    webrtc::VideoFrame f2 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(frame_buf)
                                .set_timestamp_us(150'000)
                                .set_rtp_timestamp(4500)
                                .build();
    ASSERT_EQ(enc.Encode(f2, nullptr), WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(hw_mfts.size(), 2u);
    EXPECT_EQ(hw_mfts[0]->shutdown_calls(), 1);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().width, 1280);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().height, 720);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().fps, 120);
    EXPECT_EQ(enc.GetRuntimeDiagnostics().bitrate_bps, 10'000'000u);
    EXPECT_FALSE(enc.GetRuntimeDiagnostics().reconfigure_pending);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }

  // Software MF_E_TRANSFORM_STREAM_CHANGE must stay forced across a rapid
  // quality switch back to the active dimensions.
  {
    MockH264Transform::Config sw_cfg{};
    sw_cfg.async = false;
    sw_cfg.d3d11_aware = false;
    sw_cfg.track_codec_api = true;

    std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> sw_mfts;
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->activate_transform =
        [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
          if (hardware) return false;
          Microsoft::WRL::ComPtr<MockH264Transform> next;
          next.Attach(new MockH264Transform(sw_cfg));
          sw_mfts.push_back(next);
          *out = next;
          return true;
        };

    QualityPreference pref;
    pref.max_height = 0;
    pref.max_fps = 30;
    pref.max_bitrate_bps = 0;
    SetMfH264QualityPreferenceForSession("sw-stream-change-pending", pref);

    MfH264Encoder enc(/*prefer_hardware=*/false, "sw-stream-change-pending");
    enc.SetTestHooksForTest(hooks);
    RecordingCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    webrtc::VideoCodec codec = MakeTestH264Codec(1600, 900);
    codec.startBitrate = 6'000;
    codec.maxBitrate = 20'000;
    ASSERT_EQ(enc.InitEncode(
                  &codec,
                  webrtc::VideoEncoder::Settings(
                      webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
              WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(sw_mfts.size(), 1u);

    sw_mfts[0]->QueueDeferredHaveOutputOnInputWait(
        MF_E_TRANSFORM_STREAM_CHANGE);
    auto frame_buf = webrtc::I420Buffer::Create(1600, 900);
    webrtc::I420Buffer::SetBlack(frame_buf.get());
    webrtc::VideoFrame f1 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(frame_buf)
                                .set_timestamp_us(100'000)
                                .set_rtp_timestamp(0)
                                .build();
    ASSERT_EQ(enc.Encode(f1, nullptr), WEBRTC_VIDEO_CODEC_OK);

    // Rapid switch away and back to active dims must NOT cancel stream-change rebuild.
    pref.max_height = 720;
    pref.max_fps = 30;
    SetMfH264QualityPreferenceForSession("sw-stream-change-pending", pref);
    pref.max_height = 0;
    pref.max_fps = 30;
    SetMfH264QualityPreferenceForSession("sw-stream-change-pending", pref);

    webrtc::VideoFrame f2 = webrtc::VideoFrame::Builder()
                                .set_video_frame_buffer(frame_buf)
                                .set_timestamp_us(150'000)
                                .set_rtp_timestamp(4500)
                                .build();
    ASSERT_EQ(enc.Encode(f2, nullptr), WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(sw_mfts.size(), 2u);
    EXPECT_EQ(sw_mfts[0]->shutdown_calls(), 1);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }
}

TEST_F(MfH264EncoderTest,
       LowBitrateMaxHeight1080From4kTriggersReconfigureAndHolds1080p) {
  MockH264Transform::Config hw_cfg{};
  hw_cfg.async = false;
  hw_cfg.d3d11_aware = false;

  std::vector<Microsoft::WRL::ComPtr<MockH264Transform>> hw_mfts;
  auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
  hooks->activate_transform =
      [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
        if (!hardware) return false;
        Microsoft::WRL::ComPtr<MockH264Transform> next;
        next.Attach(new MockH264Transform(hw_cfg));
        hw_mfts.push_back(next);
        *out = next;
        return true;
      };

  QualityPreference pref;
  pref.max_height = 0;
  pref.max_fps = 30;
  pref.max_bitrate_bps = 15'000'000;
  SetMfH264QualityPreferenceForSession("4k-low-bitrate-1080p", pref);

  MfH264Encoder enc(/*prefer_hardware=*/true, "4k-low-bitrate-1080p");
  enc.SetTestHooksForTest(hooks);
  RecordingCallback cb;
  ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
  webrtc::VideoCodec codec = MakeTestH264Codec(3840, 2160);
  codec.startBitrate = 15'000;
  codec.maxBitrate = 15'000;
  ASSERT_EQ(enc.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(enc.GetRuntimeDiagnostics().width, 3840);
  EXPECT_EQ(enc.GetRuntimeDiagnostics().height, 2160);

  pref.max_height = 1080;
  pref.max_fps = 30;
  pref.max_bitrate_bps = 700'000;
  SetMfH264QualityPreferenceForSession("4k-low-bitrate-1080p", pref);
  webrtc::VideoEncoder::RateControlParameters low;
  ASSERT_TRUE(low.bitrate.SetBitrate(0, 0, 700'000));
  low.framerate_fps = 30.0;
  enc.SetRates(low);

  auto frame_buf = webrtc::I420Buffer::Create(3840, 2160);
  webrtc::I420Buffer::SetBlack(frame_buf.get());
  webrtc::VideoFrame f = webrtc::VideoFrame::Builder()
                             .set_video_frame_buffer(frame_buf)
                             .set_timestamp_us(100'000)
                             .set_rtp_timestamp(0)
                             .build();
  ASSERT_EQ(enc.Encode(f, nullptr), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(hw_mfts.size(), 2u);
  EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);
  EXPECT_EQ(enc.GetRuntimeDiagnostics().width, 1920);
  EXPECT_EQ(enc.GetRuntimeDiagnostics().height, 1080);
  EXPECT_LE(enc.GetRuntimeDiagnostics().bitrate_bps, 700'000u);
  EXPECT_EQ(cb.frames.load(), 1);
  EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
}

TEST_F(MfH264EncoderTest,
       SessionSoftwareFallbackSwitchesOnlyTargetSessionAndPreservesConcurrentHardware) {
  MockH264Transform::Config hw_cfg{};
  hw_cfg.async = false;
  hw_cfg.d3d11_aware = false;
  MockH264Transform::Config sw_cfg{};
  sw_cfg.async = false;
  sw_cfg.d3d11_aware = false;

  auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
  hooks->activate_transform =
      [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
        Microsoft::WRL::ComPtr<MockH264Transform> next;
        next.Attach(new MockH264Transform(hardware ? hw_cfg : sw_cfg));
        *out = next;
        return true;
      };

  MfH264Encoder enc_a(/*prefer_hardware=*/true, "stall-sess-a");
  MfH264Encoder enc_b(/*prefer_hardware=*/true, "healthy-sess-b");
  MfH264Encoder enc_sw(/*prefer_hardware=*/false, "already-sw-sess");
  enc_a.SetTestHooksForTest(hooks);
  enc_b.SetTestHooksForTest(hooks);
  enc_sw.SetTestHooksForTest(hooks);

  RecordingCallback cb_a;
  RecordingCallback cb_b;
  RecordingCallback cb_sw;
  ASSERT_EQ(enc_a.RegisterEncodeCompleteCallback(&cb_a), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(enc_b.RegisterEncodeCompleteCallback(&cb_b), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(enc_sw.RegisterEncodeCompleteCallback(&cb_sw),
            WEBRTC_VIDEO_CODEC_OK);

  webrtc::VideoCodec codec = MakeTestH264Codec(1280, 720);
  codec.startBitrate = 2'000;
  codec.maxBitrate = 5'000;
  const webrtc::VideoEncoder::Settings settings(
      webrtc::VideoEncoder::Capabilities(false), 2, 1200);
  ASSERT_EQ(enc_a.InitEncode(&codec, settings), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(enc_b.InitEncode(&codec, settings), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(enc_sw.InitEncode(&codec, settings), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_TRUE(enc_a.GetRuntimeDiagnostics().hardware);
  EXPECT_TRUE(enc_b.GetRuntimeDiagnostics().hardware);
  EXPECT_FALSE(enc_sw.GetRuntimeDiagnostics().hardware);

  // Requesting software fallback on a software-only session returns false.
  const bool hw_allowed_before =
      MfH264Encoder::IsHardwareEncoderAllowedForProcess();
  EXPECT_FALSE(RequestSoftwareFallbackForSession("already-sw-sess"));
  EXPECT_TRUE(RequestSoftwareFallbackForSession("stall-sess-a"));

  // Requesting fallback only queues a pending switch; hardware stays active
  // until Encode() actually reconfigures the encoder.
  EXPECT_TRUE(enc_a.GetRuntimeDiagnostics().hardware);
  EXPECT_EQ(enc_a.GetRuntimeDiagnostics().software_fallback_state,
            SoftwareFallbackState::kPending);
  const auto pending_status =
      GetMfH264SoftwareFallbackStatusForSession("stall-sess-a");
  ASSERT_TRUE(pending_status.has_value());
  EXPECT_EQ(pending_status->state, SoftwareFallbackState::kPending);
  EXPECT_FALSE(
      GetMfH264SoftwareFallbackStatusForSession("healthy-sess-b").has_value());

  auto frame_buf = webrtc::I420Buffer::Create(1280, 720);
  webrtc::I420Buffer::SetBlack(frame_buf.get());
  webrtc::VideoFrame f_a = webrtc::VideoFrame::Builder()
                               .set_video_frame_buffer(frame_buf)
                               .set_timestamp_us(100'000)
                               .set_rtp_timestamp(0)
                               .build();
  webrtc::VideoFrame f_b = webrtc::VideoFrame::Builder()
                               .set_video_frame_buffer(frame_buf)
                               .set_timestamp_us(133'333)
                               .set_rtp_timestamp(3000)
                               .build();
  ASSERT_EQ(enc_a.Encode(f_a, nullptr), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(enc_b.Encode(f_b, nullptr), WEBRTC_VIDEO_CODEC_OK);

  EXPECT_FALSE(enc_a.GetRuntimeDiagnostics().hardware);
  EXPECT_EQ(enc_a.GetRuntimeDiagnostics().software_fallback_state,
            SoftwareFallbackState::kSucceeded);
  const auto succeeded_status =
      GetMfH264SoftwareFallbackStatusForSession("stall-sess-a");
  ASSERT_TRUE(succeeded_status.has_value());
  EXPECT_EQ(succeeded_status->state, SoftwareFallbackState::kSucceeded);
  EXPECT_FALSE(succeeded_status->hardware);
  EXPECT_TRUE(succeeded_status->initialized);
  EXPECT_TRUE(enc_b.GetRuntimeDiagnostics().hardware);
  EXPECT_EQ(MfH264Encoder::IsHardwareEncoderAllowedForProcess(),
            hw_allowed_before);
  EXPECT_FALSE(RequestSoftwareFallbackForSession("stall-sess-a"));

  ClearMfH264SoftwareFallbackStatusForSession("stall-sess-a");
  EXPECT_FALSE(
      GetMfH264SoftwareFallbackStatusForSession("stall-sess-a").has_value());

  EXPECT_EQ(enc_a.Release(), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(enc_b.Release(), WEBRTC_VIDEO_CODEC_OK);
  EXPECT_EQ(enc_sw.Release(), WEBRTC_VIDEO_CODEC_OK);
}

TEST_F(MfH264EncoderTest,
       SessionSoftwareFallbackReconfigureFailureReportsFailedStateAcrossRelease) {
  MockH264Transform::Config hw_cfg{};
  hw_cfg.async = false;
  hw_cfg.d3d11_aware = false;

  auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
  hooks->activate_transform =
      [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
        if (!hardware) {
          return false;
        }
        Microsoft::WRL::ComPtr<MockH264Transform> next;
        next.Attach(new MockH264Transform(hw_cfg));
        *out = next;
        return true;
      };

  MfH264Encoder enc(/*prefer_hardware=*/true, "fail-sw-sess");
  enc.SetTestHooksForTest(hooks);
  RecordingCallback cb;
  ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);

  webrtc::VideoCodec codec = MakeTestH264Codec(1280, 720);
  codec.startBitrate = 2'000;
  codec.maxBitrate = 5'000;
  const webrtc::VideoEncoder::Settings settings(
      webrtc::VideoEncoder::Capabilities(false), 2, 1200);
  ASSERT_EQ(enc.InitEncode(&codec, settings), WEBRTC_VIDEO_CODEC_OK);
  ASSERT_TRUE(enc.GetRuntimeDiagnostics().hardware);

  ASSERT_TRUE(RequestSoftwareFallbackForSession("fail-sw-sess"));
  const auto pending = GetMfH264SoftwareFallbackStatusForSession("fail-sw-sess");
  ASSERT_TRUE(pending.has_value());
  EXPECT_EQ(pending->state, SoftwareFallbackState::kPending);

  auto frame_buf = webrtc::I420Buffer::Create(1280, 720);
  webrtc::I420Buffer::SetBlack(frame_buf.get());
  webrtc::VideoFrame frame = webrtc::VideoFrame::Builder()
                                 .set_video_frame_buffer(frame_buf)
                                 .set_timestamp_us(100'000)
                                 .set_rtp_timestamp(0)
                                 .build();
  EXPECT_EQ(enc.Encode(frame, nullptr), WEBRTC_VIDEO_CODEC_ERROR);

  const auto failed = GetMfH264SoftwareFallbackStatusForSession("fail-sw-sess");
  ASSERT_TRUE(failed.has_value());
  EXPECT_EQ(failed->state, SoftwareFallbackState::kFailed);
  EXPECT_FALSE(failed->initialized);
  EXPECT_FALSE(failed->hardware);

  // Status remains observable after Release() so PeerSession sees the failure.
  EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  const auto after_release =
      GetMfH264SoftwareFallbackStatusForSession("fail-sw-sess");
  ASSERT_TRUE(after_release.has_value());
  EXPECT_EQ(after_release->state, SoftwareFallbackState::kFailed);
  ClearMfH264SoftwareFallbackStatusForSession("fail-sw-sess");
}

TEST_F(MfH264EncoderTest,
       RealPublishDiagnosticsHandlesCombinedProbeAndSoftwareCap) {
  MockH264Transform::Config sw_cfg{};
  sw_cfg.async = false;
  sw_cfg.d3d11_aware = false;

  auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
  hooks->activate_transform =
      [&](bool hardware, Microsoft::WRL::ComPtr<IMFTransform>* out) {
        if (hardware) return false;
        Microsoft::WRL::ComPtr<MockH264Transform> next;
        next.Attach(new MockH264Transform(sw_cfg));
        *out = next;
        return true;
      };

  const std::string session_id = "sw-probe-cap-real-diag";
  QualityPreference pref;
  pref.max_height = 0;
  pref.max_fps = 30;
  pref.max_bitrate_bps = 50'000'000;
  pref.minimum_bitrate_bps = 50'000'000;
  pref.enforce_bitrate_floor = true;
  SetMfH264QualityPreferenceForSession(session_id, pref);

  MfH264Encoder enc(/*prefer_hardware=*/false, session_id);
  enc.SetTestHooksForTest(hooks);
  RecordingCallback cb;
  ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
  webrtc::VideoCodec codec = MakeTestH264Codec(1920, 1080);
  codec.startBitrate = 25'000;
  codec.maxBitrate = 50'000;
  ASSERT_EQ(enc.InitEncode(
                &codec,
                webrtc::VideoEncoder::Settings(
                    webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);

  const QualitySelection expected_probe =
      SelectQuality(50'000'000, 1920, 1080, NormalizeQualityPreference(pref));
  const imcodes::remote_desktop::common::QualitySelection sel_50m{
      expected_probe.id,
      {static_cast<uint32_t>(expected_probe.width),
       static_cast<uint32_t>(expected_probe.height)},
      static_cast<uint32_t>(expected_probe.fps),
      expected_probe.bitrate_bps,
      expected_probe.bitrate_bps};

  // Sweep reserved bitrates across 25M (at cap), 30M (between cap and floor),
  // and 50M (at floor) using real PublishDiagnostics() output.
  for (const uint32_t reserved_bps : {25'000'000u, 30'000'000u, 50'000'000u}) {
    webrtc::VideoEncoder::RateControlParameters rate;
    ASSERT_TRUE(rate.bitrate.SetBitrate(0, 0, reserved_bps));
    rate.framerate_fps = 30.0;
    enc.SetRates(rate);

    const MfH264RuntimeDiagnostics diag = enc.GetRuntimeDiagnostics();
    ASSERT_TRUE(diag.initialized);
    ASSERT_FALSE(diag.hardware);
    EXPECT_EQ(diag.reserved_bitrate_bps, reserved_bps);
    EXPECT_EQ(diag.bitrate_bps, kSoftwareEncoderMaxBitrateBps);
    EXPECT_TRUE(diag.has_expected_capped_selection);
    EXPECT_EQ(diag.expected_capped_bitrate_bps, kSoftwareEncoderMaxBitrateBps);

    const MfH264QualityDecision decision =
        EvaluateMfH264QualityDecision(diag, sel_50m, 1, false);
    EXPECT_FALSE(decision.accepted) << "reserved_bps=" << reserved_bps;
    EXPECT_TRUE(decision.deferred) << "reserved_bps=" << reserved_bps;

    // Negative: unexpected drop below the expected 25M cap must still reject.
    if (reserved_bps == 30'000'000u) {
      MfH264RuntimeDiagnostics dropped = diag;
      dropped.bitrate_bps = 10'000'000u;
      const MfH264QualityDecision rejected_drop =
          EvaluateMfH264QualityDecision(dropped, sel_50m, 1, false);
      EXPECT_FALSE(rejected_drop.accepted);
      EXPECT_FALSE(rejected_drop.deferred);

      // Negative: unrelated selection neither uncapped (30M) nor probed (50M)
      // must still reject.
      const imcodes::remote_desktop::common::QualitySelection sel_35m{
          expected_probe.id,
          {static_cast<uint32_t>(expected_probe.width),
           static_cast<uint32_t>(expected_probe.height)},
          static_cast<uint32_t>(expected_probe.fps),
          35'000'000u,
          50'000'000u};
      const MfH264QualityDecision rejected_mid =
          EvaluateMfH264QualityDecision(diag, sel_35m, 1, false);
      EXPECT_FALSE(rejected_mid.accepted);
      EXPECT_FALSE(rejected_mid.deferred);
    }
  }

  // Negative: when enforce_bitrate_floor is disabled, reserved=30M requesting
  // 50M is NOT a valid floor probe and must reject.
  pref.enforce_bitrate_floor = false;
  SetMfH264QualityPreferenceForSession(session_id, pref);
  webrtc::VideoEncoder::RateControlParameters rate_30m;
  ASSERT_TRUE(rate_30m.bitrate.SetBitrate(0, 0, 30'000'000u));
  rate_30m.framerate_fps = 30.0;
  enc.SetRates(rate_30m);
  const MfH264RuntimeDiagnostics no_probe_diag = enc.GetRuntimeDiagnostics();
  EXPECT_FALSE(no_probe_diag.has_probed_uncapped_selection);
  const MfH264QualityDecision rejected_no_probe =
      EvaluateMfH264QualityDecision(no_probe_diag, sel_50m, 1, false);
  EXPECT_FALSE(rejected_no_probe.accepted);
  EXPECT_FALSE(rejected_no_probe.deferred);

  EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
}

}  // namespace
}  // namespace imcodes::rd
