#include <atomic>
#include <cassert>
#include <chrono>
#include <memory>
#include <string>
#include <thread>
#include <vector>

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
  bool Start(const H264SenderConfiguration& configuration) override {
    return configuration.IsValid();
  }
  bool Submit(H264SenderFrame,
              H264SenderCompletionCallback completion) override {
    if (completion) completion(H264SenderCompletion::kAccepted, 64);
    return true;
  }
  void Cancel(common::WorkerGeneration) noexcept override {}
};
}  // namespace

std::unique_ptr<H264SenderBackend> CreatePinnedLibwebrtcH264Sender(
    webrtc::EncodedImageCallback* callback) {
  if (callback == nullptr) return nullptr;
  return std::make_unique<StubPinnedH264Sender>();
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
  return 0;
}
