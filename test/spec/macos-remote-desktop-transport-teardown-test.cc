#include <atomic>
#include <cassert>
#include <chrono>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "codec_encoder_adapters.h"
#include "encoder_description.h"
#include "macos_media_sender_binder.h"
#include "macos_transport_session_adapter.h"
#include "pinned_libwebrtc_h264_sender.h"
#include "pinned_libwebrtc_transport_backend.h"
#include "raw_frame_conversion.h"
#include "support/webrtc_teardown_stubs.h"

namespace imcodes::remote_desktop::macos {

// Stub implementations for the two sidecar translation units linked in the
// real worker (`pinned_libwebrtc_h264_sender.cc` and `raw_frame_conversion.cc`),
// keeping this ASan/UBSan test independent of CoreVideo/libyuv while compiling
// the real `pinned_libwebrtc_transport_backend.cc` verbatim.
namespace {
class StubPinnedH264Sender final : public H264SenderBackend {
 public:
  explicit StubPinnedH264Sender(webrtc::EncodedImageCallback* callback)
      : callback_(callback) {}
  bool Start(const H264SenderConfiguration& configuration) override {
    return configuration.IsValid();
  }
  bool Submit(H264SenderFrame,
              H264SenderCompletionCallback completion) override {
    if (callback_ != nullptr &&
        imcodes::test_stubs::Control().notify_stub_h264_encoded) {
      webrtc::EncodedImage image;
      image.size_ = 64;
      webrtc::CodecSpecificInfo info;
      callback_->OnEncodedImage(image, &info);
    }
    if (completion) completion(H264SenderCompletion::kAccepted, 64);
    return true;
  }
  void Cancel(common::WorkerGeneration) noexcept override {}

 private:
  webrtc::EncodedImageCallback* callback_ = nullptr;
};
}  // namespace

std::unique_ptr<H264SenderBackend> CreatePinnedLibwebrtcH264Sender(
    webrtc::EncodedImageCallback* callback) {
  if (callback == nullptr) return nullptr;
  return std::make_unique<StubPinnedH264Sender>(callback);
}

bool ConvertFrameToI420(const common::CapturedFrame&, const I420Planes&) {
  return true;
}

std::optional<common::CapturedFrame> ConvertNv12FrameToBgra(
    const common::CapturedFrame&,
    std::size_t) {
  return std::nullopt;
}

}  // namespace imcodes::remote_desktop::macos

namespace {

using namespace imcodes::remote_desktop;
using namespace imcodes::remote_desktop::macos;

class RecordingSink final : public MacosTransportCallbackSink {
 public:
  void OnPeerConnectionState(const common::TransportCallbackStamp&,
                             common::PeerConnectionState) override {
    peer_callbacks.fetch_add(1, std::memory_order_relaxed);
  }
  void OnDataChannelState(const common::TransportCallbackStamp&,
                          common::DataChannelKind,
                          common::DataChannelState) override {}
  void OnDataChannelMessage(const common::TransportCallbackStamp&,
                            common::DataChannelKind,
                            std::string) override {}
  void OnLocalIceCandidate(const common::TransportCallbackStamp&,
                           common::IceCandidate) override {}
  void OnTransportPath(const common::TransportCallbackStamp&,
                       common::TransportPath) override {}
  void OnQualityTarget(const common::TransportCallbackStamp&,
                       common::QualityTarget target) override {
    rate_callbacks.fetch_add(1, std::memory_order_relaxed);
    last_quality_width.store(target.source_pixels.width,
                             std::memory_order_relaxed);
    last_quality_height.store(target.source_pixels.height,
                              std::memory_order_relaxed);
  }
  void OnTerminal(common::TransportTerminalReason) override {}

  std::atomic<int> peer_callbacks{0};
  std::atomic<int> rate_callbacks{0};
  std::atomic<std::uint32_t> last_quality_width{0};
  std::atomic<std::uint32_t> last_quality_height{0};
};

common::RouteAuthority MakeAuthority() {
  common::RouteAuthority authority;
  authority.identity.request_id = "req-teardown";
  authority.identity.session_id = "sess-teardown";
  authority.identity.negotiated_capability_binding = "cap-teardown";
  authority.identity.daemon_generation = 1;
  authority.identity.route_generation = 2;
  authority.lease_expires_at_unix_ms = 60'000;
  return authority;
}

std::vector<MacosTransportIceServer> MakeIce() {
  return {MacosTransportIceServer{"stun:stun.example.com:3478", "", ""}};
}

H264SenderConfiguration MakeSenderConfig() {
  H264SenderConfiguration cfg;
  cfg.generation = 2;
  cfg.encoded_pixels = common::PixelSize{1280, 720};
  return cfg;
}

void TestDoubleCloseAfterBinderDestroyed() {
  imcodes::test_stubs::ResetControl();
  RecordingSink sink;
  // Intentionally mirror WorkerRoute's declaration order: adapter first,
  // session/binder second (so C++ destroys binder BEFORE adapter).
  auto backend = CreatePinnedLibwebrtcTransportBackend();
  auto* raw_backend = backend.get();
  auto adapter = std::make_unique<MacosTransportSessionAdapter>(
      std::move(backend), sink, MakeIce());
  auto binder = std::make_unique<MacosMediaSenderBinder>();
  raw_backend->BindAdapter(adapter.get());
  raw_backend->BindMediaSender(binder.get());

  assert(adapter->StartTransport(MakeAuthority()));
  std::string answer;
  assert(adapter->NegotiateOffer("v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n", &answer));
  assert(!answer.empty());
  assert(binder->bound());
  assert(binder->Start(MakeSenderConfig()));

  // Mimic CloseTransport() before binder destruction, followed by ~adapter()
  // triggering ~PinnedLibwebrtcTransportBackend() -> second Close().
  adapter->CloseTransport();
  binder.reset();
  adapter.reset();

  // Retained encoders tearing down after BOTH binder and adapter died must not UAF.
  for (auto& enc : imcodes::test_stubs::Control().leaked_encoders) {
    webrtc::VideoEncoder::RateControlParameters params;
    params.bitrate.sum = 3'000'000;
    enc->SetRates(params);
    assert(enc->RegisterEncodeCompleteCallback(nullptr) == WEBRTC_VIDEO_CODEC_OK);
    assert(enc->Release() == WEBRTC_VIDEO_CODEC_OK);
  }
  imcodes::test_stubs::Control().leaked_encoders.clear();
}

void TestAdapterDestroyedBeforeBinder() {
  imcodes::test_stubs::ResetControl();
  RecordingSink sink;
  auto backend = CreatePinnedLibwebrtcTransportBackend();
  auto* raw_backend = backend.get();
  auto adapter = std::make_unique<MacosTransportSessionAdapter>(
      std::move(backend), sink, MakeIce());
  auto binder = std::make_unique<MacosMediaSenderBinder>();
  raw_backend->BindAdapter(adapter.get());
  raw_backend->BindMediaSender(binder.get());

  assert(adapter->StartTransport(MakeAuthority()));
  assert(binder->Start(MakeSenderConfig()));

  // Destroy adapter/backend while binder still lives, then continue using and
  // destroying binder and any retained encoders.
  adapter->CloseTransport();
  adapter.reset();
  H264SenderFrame frame;
  frame.generation = MakeSenderConfig().generation;
  frame.bytes = {std::byte{0x00}, std::byte{0x00}, std::byte{0x00},
                 std::byte{0x01}, std::byte{0x65}};
  assert(binder->Submit(std::move(frame), nullptr));
  binder->Cancel(MakeSenderConfig().generation);
  binder.reset();
  imcodes::test_stubs::Control().leaked_encoders.clear();
}

void TestFirstCloseAfterBinderDestroyed() {
  imcodes::test_stubs::ResetControl();
  RecordingSink sink;
  // Scenario A: Warmed unopened route where binder dies before ~adapter().
  {
    auto backend = CreatePinnedLibwebrtcTransportBackend();
    auto* raw_backend = backend.get();
    auto adapter = std::make_unique<MacosTransportSessionAdapter>(
        std::move(backend), sink, MakeIce());
    auto binder = std::make_unique<MacosMediaSenderBinder>();
    raw_backend->BindAdapter(adapter.get());
    raw_backend->BindMediaSender(binder.get());

    binder.reset();
    adapter.reset();
  }

  // Scenario B: Opened route where binder dies BEFORE CloseTransport() was
  // ever called (direct ~MacosTransportSessionAdapter() -> Close()).
  {
    imcodes::test_stubs::ResetControl();
    auto backend = CreatePinnedLibwebrtcTransportBackend();
    auto* raw_backend = backend.get();
    auto adapter = std::make_unique<MacosTransportSessionAdapter>(
        std::move(backend), sink, MakeIce());
    auto binder = std::make_unique<MacosMediaSenderBinder>();
    std::shared_ptr<RawVideoPath> raw = binder->raw_video();
    raw_backend->BindAdapter(adapter.get());
    raw_backend->BindMediaSender(binder.get());

    assert(adapter->StartTransport(MakeAuthority()));
    std::string answer;
    assert(adapter->NegotiateOffer("v=0\r\n", &answer));

    // Destroy binder first while transport is still open.
    binder.reset();
    // Now ~adapter() invokes CloseTransport() -> backend_->Close() for the
    // FIRST time with dead binder_, then ~PinnedLibwebrtcTransportBackend()
    // calls Close() a SECOND time.
    adapter.reset();

    // Sink must have been cleared from RawVideoPath without dereferencing binder.
    common::CapturedFrame frame;
    frame.encoded_pixels = common::PixelSize{640, 360};
    assert(!raw->PushFrame(frame));
    imcodes::test_stubs::Control().leaked_encoders.clear();
  }
}

void TestPumpAndDirectBackendCloseIdempotency() {
  imcodes::test_stubs::ResetControl();
  imcodes::test_stubs::Control().hold_encoder_past_close = false;
  RecordingSink sink;

  auto backend = CreatePinnedLibwebrtcTransportBackend();
  auto adapter = std::make_unique<MacosTransportSessionAdapter>(
      CreatePinnedLibwebrtcTransportBackend(), sink, MakeIce());
  auto binder = std::make_unique<MacosMediaSenderBinder>();
  binder->raw_video()->AllowRawCodecs(true);
  backend->BindAdapter(adapter.get());
  backend->BindMediaSender(binder.get());

  MacosTransportBackendConfiguration cfg;
  cfg.ice_servers = MakeIce();
  cfg.identity = MakeAuthority().identity;
  assert(backend->Open(cfg));
  assert(binder->Start(MakeSenderConfig()));
  // Let ImcodesVideoTrackSource::Pump() iterate reading raw_->configured_pixels().
  std::this_thread::sleep_for(std::chrono::milliseconds(160));
  binder->Cancel(MakeSenderConfig().generation);
  std::this_thread::sleep_for(std::chrono::milliseconds(90));

  // Destroy binder before backend->Close() and repeated Close() calls.
  binder.reset();
  backend->Close();
  backend->Close();

  // Closed backend rejects subsequent Bind/Open/Negotiate calls safely.
  std::string answer;
  assert(!backend->Open(cfg));
  assert(!backend->NegotiateOffer("v=0\r\n", &answer));
  backend.reset();
  adapter.reset();
}

void TestOpenFailureCleanupPaths() {
  struct FailureFlag {
    bool imcodes::test_stubs::StubControl::* member;
  };
  const FailureFlag flags[] = {
      {&imcodes::test_stubs::StubControl::fail_thread_start},
      {&imcodes::test_stubs::StubControl::fail_create_factory},
      {&imcodes::test_stubs::StubControl::fail_create_peer},
      {&imcodes::test_stubs::StubControl::fail_create_video_track},
      {&imcodes::test_stubs::StubControl::fail_add_track},
      {&imcodes::test_stubs::StubControl::fail_set_bitrate_limits},
  };

  for (const auto& flag : flags) {
    imcodes::test_stubs::ResetControl();
    imcodes::test_stubs::Control().*(flag.member) = true;
    RecordingSink sink;
    auto backend = CreatePinnedLibwebrtcTransportBackend();
    auto* raw_backend = backend.get();
    auto adapter = std::make_unique<MacosTransportSessionAdapter>(
        std::move(backend), sink, MakeIce());
    auto binder = std::make_unique<MacosMediaSenderBinder>();
    raw_backend->BindAdapter(adapter.get());
    raw_backend->BindMediaSender(binder.get());

    assert(!adapter->StartTransport(MakeAuthority()));
    binder.reset();
    adapter.reset();
    imcodes::test_stubs::Control().leaked_encoders.clear();
  }
}

void TestConcurrentCloseRace() {
  for (int iter = 0; iter < 10; ++iter) {
    imcodes::test_stubs::ResetControl();
    RecordingSink sink;
    auto backend = CreatePinnedLibwebrtcTransportBackend();
    auto* raw_backend = backend.get();
    auto adapter = std::make_unique<MacosTransportSessionAdapter>(
        std::move(backend), sink, MakeIce());
    auto binder = std::make_unique<MacosMediaSenderBinder>();
    auto raw = binder->raw_video();
    raw_backend->BindAdapter(adapter.get());
    raw_backend->BindMediaSender(binder.get());
    assert(adapter->StartTransport(MakeAuthority()));
    assert(binder->Start(MakeSenderConfig()));

    std::atomic<bool> stop{false};
    std::thread activity([&] {
      int n = 0;
      while (!stop.load(std::memory_order_acquire)) {
        std::string ans;
        (void)raw_backend->NegotiateOffer("v=0\r\n", &ans);
        (void)raw_backend->SampleTraffic();
        common::CapturedFrame f;
        f.encoded_pixels = common::PixelSize{640, 360};
        (void)raw->PushFrame(f);
        if ((++n % 4) == 0) std::this_thread::yield();
      }
    });

    std::this_thread::sleep_for(std::chrono::milliseconds(10));
    adapter->CloseTransport();
    stop.store(true, std::memory_order_release);
    activity.join();

    binder.reset();
    adapter.reset();
    imcodes::test_stubs::Control().leaked_encoders.clear();
  }
}

void TestAudioTrackDefaultDisabledAndToggle() {
  imcodes::test_stubs::ResetControl();
  RecordingSink sink;
  auto backend = CreatePinnedLibwebrtcTransportBackend();
  auto* raw_backend = backend.get();
  auto buffer = raw_backend->AudioBuffer();
  assert(buffer != nullptr);
  assert(!buffer->enabled());

  auto adapter = std::make_unique<MacosTransportSessionAdapter>(
      std::move(backend), sink, MakeIce());
  auto binder = std::make_unique<MacosMediaSenderBinder>();
  raw_backend->BindAdapter(adapter.get());
  raw_backend->BindMediaSender(binder.get());
  assert(adapter->StartTransport(MakeAuthority()));
  assert(!buffer->enabled());

  adapter->SetAudioEnabled(true);
  assert(buffer->enabled());
  adapter->SetAudioEnabled(false);
  assert(!buffer->enabled());

  adapter->CloseTransport();
  binder.reset();
  adapter.reset();
  assert(!buffer->enabled());
}

void TestRawCodecOfferReordersH264FirstAndHardwareStaysUntouched() {
  const std::string h264_first_offer =
      "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n"
      "m=video 9 UDP/TLS/RTP/SAVPF 109 114 96 97 100 101 98 99\r\n"
      "a=rtpmap:109 H264/90000\r\na=rtpmap:114 rtx/90000\r\na=fmtp:114 apt=109\r\n"
      "a=rtpmap:96 VP8/90000\r\na=rtpmap:97 rtx/90000\r\na=fmtp:97 apt=96\r\n"
      "a=rtpmap:100 VP9/90000\r\na=fmtp:100 profile-id=2\r\n"
      "a=rtpmap:101 rtx/90000\r\na=fmtp:101 apt=100\r\n"
      "a=rtpmap:98 VP9/90000\r\na=fmtp:98 profile-id=0\r\n"
      "a=rtpmap:99 rtx/90000\r\na=fmtp:99 apt=98\r\n";

  // 1. Raw-allowed Mac: Offer passed into SetRemoteDescription is reordered to
  // VP9 profile-id=0 first, ahead of VP9 profile-id=2, VP8, and H264.
  {
    imcodes::test_stubs::ResetControl();
    RecordingSink sink;
    auto backend = CreatePinnedLibwebrtcTransportBackend();
    auto* raw_backend = backend.get();
    auto adapter = std::make_unique<MacosTransportSessionAdapter>(
        std::move(backend), sink, MakeIce());
    auto binder = std::make_unique<MacosMediaSenderBinder>();
    binder->raw_video()->AllowRawCodecs(true);
    raw_backend->BindAdapter(adapter.get());
    raw_backend->BindMediaSender(binder.get());
    assert(adapter->StartTransport(MakeAuthority()));
    std::string answer;
    assert(adapter->NegotiateOffer(h264_first_offer, &answer));
    assert(imcodes::test_stubs::Control().last_remote_offer_sdp.find(
               "m=video 9 UDP/TLS/RTP/SAVPF 98 99 100 101 96 97 109 114\r\n") !=
           std::string::npos);
    adapter->CloseTransport();
    binder.reset();
    adapter.reset();
    imcodes::test_stubs::Control().leaked_encoders.clear();
  }

  // 2. Hardware H.264 Mac (raw_codecs_allowed == false): Offer stays untouched.
  {
    imcodes::test_stubs::ResetControl();
    RecordingSink sink;
    auto backend = CreatePinnedLibwebrtcTransportBackend();
    auto* raw_backend = backend.get();
    auto adapter = std::make_unique<MacosTransportSessionAdapter>(
        std::move(backend), sink, MakeIce());
    auto binder = std::make_unique<MacosMediaSenderBinder>();
    binder->raw_video()->AllowRawCodecs(false);
    raw_backend->BindAdapter(adapter.get());
    raw_backend->BindMediaSender(binder.get());
    assert(adapter->StartTransport(MakeAuthority()));
    std::string answer;
    assert(adapter->NegotiateOffer(h264_first_offer, &answer));
    assert(imcodes::test_stubs::Control().last_remote_offer_sdp ==
           h264_first_offer);
    adapter->CloseTransport();
    binder.reset();
    adapter.reset();
    imcodes::test_stubs::Control().leaked_encoders.clear();
  }
}

void TestSetRatesUsesPhysicalDisplayAndInitEncodeSyncsCodecAndFactsGen() {
  // 1. RawCodecEncoder(VP8) after 640x336 re-init must still report physical
  // 5120x2700 source_pixels and sync negotiated_codec() + encoder_facts_generation().
  {
    imcodes::test_stubs::ResetControl();
    imcodes::test_stubs::Control().create_codec_name = "VP8";
    imcodes::test_stubs::Control().init_codec_width = 640;
    imcodes::test_stubs::Control().init_codec_height = 336;
    RecordingSink sink;
    auto backend = CreatePinnedLibwebrtcTransportBackend();
    auto* raw_backend = backend.get();
    auto adapter = std::make_unique<MacosTransportSessionAdapter>(
        std::move(backend), sink, MakeIce());
    auto binder = std::make_unique<MacosMediaSenderBinder>();
    auto raw = binder->raw_video();
    raw->AllowRawCodecs(true);
    raw->SetNegotiatedCodec(NegotiatedVideoCodec::kVp9);
    H264SenderConfiguration cfg = MakeSenderConfig();
    cfg.encoded_pixels = common::PixelSize{5120, 2700};
    assert(binder->Start(cfg));
    const std::uint64_t gen_before = raw->encoder_facts_generation();

    raw_backend->BindAdapter(adapter.get());
    raw_backend->BindMediaSender(binder.get());
    assert(adapter->StartTransport(MakeAuthority()));
    assert(raw->negotiated_codec() == NegotiatedVideoCodec::kVp8);
    assert(raw->encoder_facts().has_value() &&
           raw->encoder_facts()->codec == NegotiatedVideoCodec::kVp8);
    assert(raw->encoder_facts_generation() > gen_before);
    assert(!imcodes::test_stubs::Control().leaked_encoders.empty());
    webrtc::VideoEncoder::RateControlParameters post_start_rate;
    post_start_rate.bitrate.sum = 8'000'000;
    imcodes::test_stubs::Control().leaked_encoders.back()->SetRates(
        post_start_rate);

    assert(sink.rate_callbacks.load() == 1);
    assert(sink.last_quality_width.load() == 5120 &&
           sink.last_quality_height.load() == 2700);

    adapter->CloseTransport();
    binder.reset();
    adapter.reset();
    imcodes::test_stubs::Control().leaked_encoders.clear();
  }

  // 2. PassthroughH264Encoder clears stale raw_active() state, reports H.264
  // facts + bumps encoder_facts_generation(), and keeps physical source_pixels.
  {
    imcodes::test_stubs::ResetControl();
    imcodes::test_stubs::Control().create_codec_name = "H264";
    imcodes::test_stubs::Control().init_codec_width = 640;
    imcodes::test_stubs::Control().init_codec_height = 336;
    RecordingSink sink;
    auto backend = CreatePinnedLibwebrtcTransportBackend();
    auto* raw_backend = backend.get();
    auto adapter = std::make_unique<MacosTransportSessionAdapter>(
        std::move(backend), sink, MakeIce());
    auto binder = std::make_unique<MacosMediaSenderBinder>();
    auto raw = binder->raw_video();
    raw->AllowRawCodecs(true);
    raw->SetNegotiatedCodec(NegotiatedVideoCodec::kVp9);
    H264SenderConfiguration cfg = MakeSenderConfig();
    cfg.encoded_pixels = common::PixelSize{2560, 1440};
    assert(binder->Start(cfg));
    const std::uint64_t gen_before = raw->encoder_facts_generation();

    raw_backend->BindAdapter(adapter.get());
    raw_backend->BindMediaSender(binder.get());
    assert(adapter->StartTransport(MakeAuthority()));
    assert(raw->negotiated_codec() == NegotiatedVideoCodec::kH264);
    assert(!raw->raw_active());
    assert(raw->encoder_facts().has_value() &&
           raw->encoder_facts()->codec == NegotiatedVideoCodec::kH264);
    assert(raw->encoder_facts_generation() > gen_before);
    assert(!imcodes::test_stubs::Control().leaked_encoders.empty());
    webrtc::VideoEncoder::RateControlParameters post_start_rate;
    post_start_rate.bitrate.sum = 10'000'000;
    imcodes::test_stubs::Control().leaked_encoders.back()->SetRates(
        post_start_rate);

    assert(sink.rate_callbacks.load() == 1);
    assert(sink.last_quality_width.load() == 2560 &&
           sink.last_quality_height.load() == 1440);

    adapter->CloseTransport();
    binder.reset();
    adapter.reset();
    imcodes::test_stubs::Control().leaked_encoders.clear();
  }
}

class CountingH264Adapter final : public ReconfigurableEncoder {
 public:
  CountingH264Adapter(MacosMediaSenderBinder* binder,
                      common::WorkerGeneration generation)
      : binder_(binder), generation_(generation) {}
  common::ReadinessState ProbeReadiness() override {
    return common::ReadinessState::kReady;
  }
  bool Configure(const common::EncoderConfiguration& configuration,
                 common::H264AccessUnitSink) override {
    configuration_ = configuration;
    return true;
  }
  bool Encode(common::CapturedFrame, bool) override {
    ++encode_count;
    H264SenderFrame frame;
    frame.generation = generation_;
    frame.bytes = {std::byte{0x00}, std::byte{0x00}, std::byte{0x00},
                   std::byte{0x01}, std::byte{0x65}};
    if (binder_ != nullptr) return binder_->Submit(std::move(frame), nullptr);
    return true;
  }
  void Stop() noexcept override {}
  common::EncoderClass ImplementationClass() const noexcept override {
    return common::EncoderClass::kSoftware;
  }
  std::uint64_t DroppedFrames() const noexcept override { return 0; }
  common::PixelFormat PreferredInputFormat() const noexcept override {
    return common::PixelFormat::kBgra8888;
  }
  bool ReconfigureFromQualitySelection(
      const imcodes::rd::QualitySelection&) override {
    return true;
  }
  std::optional<common::EncoderConfiguration> Configuration() const override {
    return configuration_;
  }
  void SetConfigurationObserver(std::function<void()>) override {}

  int encode_count = 0;

 private:
  MacosMediaSenderBinder* binder_ = nullptr;
  common::WorkerGeneration generation_ = 0;
  common::EncoderConfiguration configuration_{};
};

class ForwardingVideoSink final
    : public webrtc::VideoSinkInterface<webrtc::VideoFrame> {
 public:
  explicit ForwardingVideoSink(std::thread::id submit_thread_id)
      : submit_thread_id_(submit_thread_id) {}

  void SetActiveEncoder(webrtc::VideoEncoder* enc,
                        const std::shared_ptr<RawVideoPath>& raw) {
    std::lock_guard lock(mutex_);
    encoder_ = enc;
    raw_ = raw;
  }
  void OnFrame(const webrtc::VideoFrame& frame) override {
    // ImcodesVideoTrackSource's background pump emits placeholder frames on a
    // worker thread; only count/encode captured frames pushed on the test's
    // submit thread so background placeholder frames never leak across a switch.
    if (std::this_thread::get_id() != submit_thread_id_) {
      ignored_background_frames.fetch_add(1, std::memory_order_relaxed);
      return;
    }
    webrtc::VideoEncoder* encoder = nullptr;
    std::shared_ptr<RawVideoPath> raw;
    {
      std::lock_guard lock(mutex_);
      encoder = encoder_;
      raw = raw_;
    }
    if (encoder == nullptr || raw == nullptr || !raw->raw_active()) return;
    delivered_frames.fetch_add(1, std::memory_order_relaxed);
    encoder->Encode(frame, nullptr);
  }
  std::atomic<int> delivered_frames{0};
  std::atomic<int> ignored_background_frames{0};

 private:
  const std::thread::id submit_thread_id_;
  std::mutex mutex_;
  webrtc::VideoEncoder* encoder_ = nullptr;
  std::shared_ptr<RawVideoPath> raw_;
};

class CountingEncodedCallback final : public webrtc::EncodedImageCallback {
 public:
  Result OnEncodedImage(const webrtc::EncodedImage&,
                        const webrtc::CodecSpecificInfo*) override {
    imcodes::test_stubs::Control().encoded_image_count.fetch_add(
        1, std::memory_order_relaxed);
    return Result(Result::OK);
  }
};

class TestFrameStorage final : public common::FrameStorage {
 public:
  explicit TestFrameStorage(std::size_t n) : bytes_(n, std::byte{0x7f}) {}
  const std::byte* data() const noexcept override { return bytes_.data(); }
  std::size_t size() const noexcept override { return bytes_.size(); }

 private:
  std::vector<std::byte> bytes_;
};

common::CapturedFrame MakeBgraFrame(std::uint32_t width,
                                    std::uint32_t height) {
  common::CapturedFrame frame;
  frame.pixel_format = common::PixelFormat::kBgra8888;
  frame.encoded_pixels = {width, height};
  frame.row_bytes = width * 4;
  frame.capture_time_us = 100;
  frame.color_primaries = common::ColorPrimaries::kBt709;
  frame.storage = std::make_shared<TestFrameStorage>(
      static_cast<std::size_t>(width) * height * 4);
  return frame;
}

void TestRenegotiationPreservesActiveEncoderAndSwitchesWhenReplaced() {
  imcodes::test_stubs::ResetControl();
  imcodes::test_stubs::Control().notify_stub_h264_encoded = true;
  imcodes::test_stubs::Control().create_codec_name = "H264";
  imcodes::test_stubs::Control().init_codec_width = 1920;
  imcodes::test_stubs::Control().init_codec_height = 1080;
  imcodes::test_stubs::Control().fake_answer_sdp =
      "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n"
      "m=video 9 UDP/TLS/RTP/SAVPF 109 114 96 97 98 99\r\n"
      "a=rtpmap:109 H264/90000\r\na=rtpmap:114 rtx/90000\r\na=fmtp:114 apt=109\r\n"
      "a=rtpmap:96 VP8/90000\r\na=rtpmap:97 rtx/90000\r\na=fmtp:97 apt=96\r\n"
      "a=rtpmap:98 VP9/90000\r\na=fmtp:98 profile-id=0\r\n"
      "a=rtpmap:99 rtx/90000\r\na=fmtp:99 apt=98\r\n";

  const std::string h264_first_offer =
      "v=0\r\no=- 2 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n"
      "m=video 9 UDP/TLS/RTP/SAVPF 109 114 96 97 98 99\r\n"
      "a=rtpmap:109 H264/90000\r\na=rtpmap:114 rtx/90000\r\na=fmtp:114 apt=109\r\n"
      "a=rtpmap:96 VP8/90000\r\na=rtpmap:97 rtx/90000\r\na=fmtp:97 apt=96\r\n"
      "a=rtpmap:98 VP9/90000\r\na=fmtp:98 profile-id=0\r\n"
      "a=rtpmap:99 rtx/90000\r\na=fmtp:99 apt=98\r\n";

  RecordingSink sink;
  auto backend = CreatePinnedLibwebrtcTransportBackend();
  auto* raw_backend = backend.get();
  auto adapter = std::make_unique<MacosTransportSessionAdapter>(
      std::move(backend), sink, MakeIce());
  auto binder = std::make_unique<MacosMediaSenderBinder>();
  auto raw = binder->raw_video();
  raw->AllowRawCodecs(true);

  H264SenderConfiguration sender_cfg = MakeSenderConfig();
  sender_cfg.encoded_pixels = {1920, 1080};
  CountingH264Adapter h264_adapter(binder.get(), sender_cfg.generation);
  RawFrameEncoderAdapter raw_adapter(raw);
  CodecSwitchingEncoderAdapter switcher(h264_adapter, raw_adapter, raw);
  common::EncoderConfiguration enc_cfg{
      .encoded_pixels = {1920, 1080},
      .frame_rate = 30,
      .bitrate_bps = 4'000'000,
      .profile = common::H264Profile::kConstrainedBaseline,
  };
  assert(switcher.Configure(enc_cfg, nullptr));
  assert(binder->Start(sender_cfg));

  raw_backend->BindAdapter(adapter.get());
  raw_backend->BindMediaSender(binder.get());
  // AddTrack inside StartTransport instantiates PassthroughH264Encoder ("H264")
  // and leaves it retained in Control().leaked_encoders.
  assert(adapter->StartTransport(MakeAuthority()));
  assert(raw->negotiated_codec() == NegotiatedVideoCodec::kH264);
  assert(!raw->raw_active());
  assert(imcodes::test_stubs::Control().last_source != nullptr);

  ForwardingVideoSink video_sink(std::this_thread::get_id());
  imcodes::test_stubs::Control().last_source->AddOrUpdateSink(
      &video_sink, webrtc::VideoSinkWants{});

  // 1. Initial H.264-first Offer negotiates VP9 in SDP answer while H.264
  // encoder actually owns the route. Frame must still route via H.264.
  std::string answer1;
  assert(adapter->NegotiateOffer(h264_first_offer, &answer1));
  assert(raw->sdp_negotiated_codec() == NegotiatedVideoCodec::kVp9);
  assert(raw->negotiated_codec() == NegotiatedVideoCodec::kH264);
  assert(!raw->raw_active());
  assert(switcher.Encode(MakeBgraFrame(1920, 1080), false));
  assert(h264_adapter.encode_count == 1);
  assert(video_sink.delivered_frames.load() == 0);
  assert(imcodes::test_stubs::Control().encoded_image_count.load() == 1);

  // 2. Repeat negotiation on the SAME peer reusing the existing H.264 encoder:
  // SDP candidate updates to VP9, but live H.264 routing & encoder stay intact.
  std::string answer2;
  assert(adapter->NegotiateOffer(h264_first_offer, &answer2));
  assert(raw->sdp_negotiated_codec() == NegotiatedVideoCodec::kVp9);
  assert(raw->negotiated_codec() == NegotiatedVideoCodec::kH264);
  assert(!raw->raw_active());
  assert(raw->encoder_facts().has_value() &&
         raw->encoder_facts()->codec == NegotiatedVideoCodec::kH264);
  assert(switcher.Encode(MakeBgraFrame(1920, 1080), false));
  assert(h264_adapter.encode_count == 2);
  assert(video_sink.delivered_frames.load() == 0);
  assert(imcodes::test_stubs::Control().encoded_image_count.load() == 2);

  // 3. True encoder switch to VP8 updates routing and keeps sending frames.
  assert(imcodes::test_stubs::Control().last_encoder_factory != nullptr);
  auto vp8_enc = imcodes::test_stubs::Control().last_encoder_factory->Create(
      webrtc::Environment{}, webrtc::SdpVideoFormat("VP8"));
  assert(vp8_enc != nullptr);
  CountingEncodedCallback vp8_cb;
  assert(vp8_enc->RegisterEncodeCompleteCallback(&vp8_cb) ==
         WEBRTC_VIDEO_CODEC_OK);
  webrtc::VideoCodec vp8_codec{1920, 1080};
  assert(vp8_enc->InitEncode(&vp8_codec, webrtc::VideoEncoder::Settings{0, 2, 0}) ==
         WEBRTC_VIDEO_CODEC_OK);
  video_sink.SetActiveEncoder(vp8_enc.get(), raw);

  assert(raw->negotiated_codec() == NegotiatedVideoCodec::kVp8);
  assert(raw->raw_active());

  // Counterexample: a late placeholder frame arriving from another thread after
  // VP8 is active must not increment delivered_frames or encoded_image_count.
  std::thread late_pump_frame([&] {
    auto buf = webrtc::I420Buffer::Create(640, 360);
    webrtc::I420Buffer::SetBlack(buf.get());
    video_sink.OnFrame(webrtc::VideoFrame(buf, 0));
  });
  late_pump_frame.join();
  assert(video_sink.ignored_background_frames.load() >= 1);
  assert(video_sink.delivered_frames.load() == 0);
  assert(imcodes::test_stubs::Control().encoded_image_count.load() == 2);

  assert(switcher.Encode(MakeBgraFrame(1920, 1080), false));
  assert(h264_adapter.encode_count == 2);
  assert(video_sink.delivered_frames.load() == 1);
  assert(imcodes::test_stubs::Control().encoded_image_count.load() == 3);

  imcodes::test_stubs::Control().last_source->RemoveSink(&video_sink);
  vp8_enc->Release();
  vp8_enc.reset();
  adapter->CloseTransport();
  binder.reset();
  adapter.reset();
  for (auto& enc : imcodes::test_stubs::Control().leaked_encoders) {
    enc->Release();
  }
  imcodes::test_stubs::Control().leaked_encoders.clear();
}

void TestLateEncoderReleaseCannotClearSuccessorFactsOrGeneration() {
  imcodes::test_stubs::ResetControl();
  imcodes::test_stubs::Control().notify_stub_h264_encoded = true;
  imcodes::test_stubs::Control().create_codec_name = "H264";
  imcodes::test_stubs::Control().init_codec_width = 1280;
  imcodes::test_stubs::Control().init_codec_height = 720;

  RecordingSink sink;
  auto backend = CreatePinnedLibwebrtcTransportBackend();
  auto* raw_backend = backend.get();
  auto adapter = std::make_unique<MacosTransportSessionAdapter>(
      std::move(backend), sink, MakeIce());
  auto binder = std::make_unique<MacosMediaSenderBinder>();
  auto raw = binder->raw_video();
  raw->AllowRawCodecs(true);
  raw->SetNegotiatedCodec(NegotiatedVideoCodec::kVp9);
  assert(binder->Start(MakeSenderConfig()));

  raw_backend->BindAdapter(adapter.get());
  raw_backend->BindMediaSender(binder.get());
  assert(adapter->StartTransport(MakeAuthority()));
  assert(imcodes::test_stubs::Control().leaked_encoders.size() == 1);
  auto enc_h264 = std::move(imcodes::test_stubs::Control().leaked_encoders.back());
  imcodes::test_stubs::Control().leaked_encoders.pop_back();

  EncoderAnnouncement announcement;
  EncoderDescriptionInput desc_in;
  desc_in.negotiated = raw->negotiated_codec();
  desc_in.raw_codecs_allowed = raw->raw_codecs_allowed();
  desc_in.raw_facts = raw->encoder_facts();
  const EncoderDescription h264_desc = DescribeEncoder(desc_in);
  assert(h264_desc.codec == "h264");
  assert(announcement.Needed(h264_desc));
  announcement.Sent(h264_desc);

  // Successor VP8 initializes BEFORE old H264 releases (with unchanged bitrate).
  assert(imcodes::test_stubs::Control().last_encoder_factory != nullptr);
  auto enc_vp8 = imcodes::test_stubs::Control().last_encoder_factory->Create(
      webrtc::Environment{}, webrtc::SdpVideoFormat("VP8"));
  assert(enc_vp8 != nullptr);
  webrtc::VideoCodec vp8_codec{1280, 720};
  const std::uint64_t gen_before_switch = raw->encoder_facts_generation();
  assert(enc_vp8->InitEncode(&vp8_codec, webrtc::VideoEncoder::Settings{0, 8, 0}) ==
         WEBRTC_VIDEO_CODEC_OK);
  const std::uint64_t gen_after_vp8 = raw->encoder_facts_generation();
  assert(gen_after_vp8 > gen_before_switch);
  const int expected_cores = RawEncoderCoreBudget(8);
  assert(raw->encoder_facts().has_value());
  assert(raw->encoder_facts()->codec == NegotiatedVideoCodec::kVp8);
  assert(raw->encoder_facts()->cores == expected_cores);

  // Unchanged bitrate switch is still immediately announcable.
  desc_in.negotiated = raw->negotiated_codec();
  desc_in.raw_facts = raw->encoder_facts();
  const EncoderDescription vp8_desc = DescribeEncoder(desc_in);
  assert(vp8_desc.codec == "vp8" && vp8_desc.threads == expected_cores);
  assert(announcement.Needed(vp8_desc));
  announcement.Sent(vp8_desc);

  // Late Release() and destruction of evicted H264 encoder must NOT clear VP8
  // facts or bump generation.
  enc_h264->Release();
  enc_h264.reset();
  assert(raw->encoder_facts().has_value());
  assert(raw->encoder_facts()->codec == NegotiatedVideoCodec::kVp8);
  assert(raw->encoder_facts()->cores == expected_cores);
  assert(raw->encoder_facts_generation() == gen_after_vp8);
  assert(raw->negotiated_codec() == NegotiatedVideoCodec::kVp8);
  assert(raw->raw_active());

  // Identical-facts replacement (second VP8) must also take ownership so late
  // Release() of enc_vp8 cannot clear enc_vp8_2.
  auto enc_vp8_2 = imcodes::test_stubs::Control().last_encoder_factory->Create(
      webrtc::Environment{}, webrtc::SdpVideoFormat("VP8"));
  assert(enc_vp8_2 != nullptr);
  assert(enc_vp8_2->InitEncode(&vp8_codec, webrtc::VideoEncoder::Settings{0, 8, 0}) ==
         WEBRTC_VIDEO_CODEC_OK);
  assert(raw->encoder_facts_generation() == gen_after_vp8);
  enc_vp8->Release();
  enc_vp8.reset();
  assert(raw->encoder_facts().has_value());
  assert(raw->encoder_facts()->codec == NegotiatedVideoCodec::kVp8);
  assert(raw->encoder_facts_generation() == gen_after_vp8);

  // Current owner Release() clears facts cleanly, bumps generation, and falls
  // back to the SDP candidate.
  enc_vp8_2->Release();
  enc_vp8_2.reset();
  assert(!raw->encoder_facts().has_value());
  assert(raw->encoder_facts_generation() > gen_after_vp8);
  assert(raw->negotiated_codec() == NegotiatedVideoCodec::kVp9);

  adapter->CloseTransport();
  binder.reset();
  adapter.reset();
  imcodes::test_stubs::Control().leaked_encoders.clear();
}

}  // namespace

int main() {
  TestDoubleCloseAfterBinderDestroyed();
  TestAdapterDestroyedBeforeBinder();
  TestFirstCloseAfterBinderDestroyed();
  TestPumpAndDirectBackendCloseIdempotency();
  TestOpenFailureCleanupPaths();
  TestConcurrentCloseRace();
  TestAudioTrackDefaultDisabledAndToggle();
  TestRawCodecOfferReordersH264FirstAndHardwareStaysUntouched();
  TestSetRatesUsesPhysicalDisplayAndInitEncodeSyncsCodecAndFactsGen();
  TestRenegotiationPreservesActiveEncoderAndSwitchesWhenReplaced();
  TestLateEncoderReleaseCannotClearSuccessorFactsOrGeneration();
  return 0;
}
