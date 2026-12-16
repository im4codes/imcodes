#include "../remote-desktop-common/webrtc_traffic_stats.h"
#include "api/stats/rtc_stats_collector_callback.h"
#include "pinned_libwebrtc_transport_backend.h"

#include <algorithm>
#include <atomic>
#include <thread>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "../remote-desktop-common/audio_loopback_buffer.h"
#include "../remote-desktop-common/data_channel_constants.h"
#include "../remote-desktop-common/loopback_audio_device_module.h"
#include "../remote-desktop-common/quality_ladder.h"
#include "../remote-desktop-common/video_sender_bitrate.h"
#include "api/audio/audio_device.h"
#include "api/audio_codecs/builtin_audio_decoder_factory.h"
#include "api/audio_codecs/builtin_audio_encoder_factory.h"
#include "api/create_modular_peer_connection_factory.h"
#include "api/enable_media.h"
#include "api/data_channel_interface.h"
#include "api/environment/environment.h"
#include "api/jsep.h"
#include "api/make_ref_counted.h"
#include "api/media_stream_interface.h"
#include "api/peer_connection_interface.h"
#include "api/rtc_error.h"
#include "api/scoped_refptr.h"
#include "api/set_local_description_observer_interface.h"
#include "api/set_remote_description_observer_interface.h"
#include "api/video/color_space.h"
#include "api/video/i420_buffer.h"
#include "api/video/video_frame.h"
#include "api/rtp_parameters.h"
#include "api/rtp_transceiver_interface.h"
#include "rtc_base/time_utils.h"
#include "api/video_codecs/sdp_video_format.h"
#include "api/video_codecs/video_encoder.h"
#include "api/video_codecs/video_decoder.h"
#include "api/video_codecs/video_decoder_factory.h"
#include "api/video_codecs/video_encoder_factory.h"
#include "macos_media_sender_binder.h"
#include "modules/audio_device/include/audio_device_default.h"
#include "modules/video_coding/codecs/vp8/include/vp8.h"
#include "modules/video_coding/codecs/vp9/include/vp9.h"
#include "modules/video_coding/include/video_error_codes.h"
#include "pinned_libwebrtc_h264_sender.h"
#include "raw_codec_policy.h"
#include "raw_frame_conversion.h"
#include "raw_video_path.h"
#include "video_codec_selection.h"
#include "rtc_base/ref_counted_object.h"
#include "rtc_base/thread.h"

namespace imcodes::remote_desktop::macos {
namespace {

common::PeerConnectionState TranslatePeerState(
    webrtc::PeerConnectionInterface::PeerConnectionState state) {
  switch (state) {
    case webrtc::PeerConnectionInterface::PeerConnectionState::kNew:
      return common::PeerConnectionState::kNew;
    case webrtc::PeerConnectionInterface::PeerConnectionState::kConnecting:
      return common::PeerConnectionState::kConnecting;
    case webrtc::PeerConnectionInterface::PeerConnectionState::kConnected:
      return common::PeerConnectionState::kConnected;
    case webrtc::PeerConnectionInterface::PeerConnectionState::kDisconnected:
      return common::PeerConnectionState::kDisconnected;
    case webrtc::PeerConnectionInterface::PeerConnectionState::kFailed:
      return common::PeerConnectionState::kFailed;
    case webrtc::PeerConnectionInterface::PeerConnectionState::kClosed:
      return common::PeerConnectionState::kClosed;
  }
  // Unknown upstream state must not be read as progress.
  return common::PeerConnectionState::kFailed;
}

common::DataChannelState TranslateChannelState(
    webrtc::DataChannelInterface::DataState state) {
  switch (state) {
    case webrtc::DataChannelInterface::kConnecting:
      return common::DataChannelState::kConnecting;
    case webrtc::DataChannelInterface::kOpen:
      return common::DataChannelState::kOpen;
    case webrtc::DataChannelInterface::kClosing:
    case webrtc::DataChannelInterface::kClosed:
      return common::DataChannelState::kClosed;
  }
  return common::DataChannelState::kFailed;
}

std::optional<common::DataChannelKind> ChannelKindForLabel(
    std::string_view label) {
  for (const common::DataChannelKind kind : kRequiredDataChannels) {
    if (label == DataChannelLabel(kind))
      return kind;
  }
  return std::nullopt;
}

using AdapterSlot = std::shared_ptr<std::atomic<MacosTransportSessionAdapter*>>;

// Per-channel observer. Holds only the channel kind and a weak atomic slot to
// the adapter; Close() clears the slot before stopping the signaling thread.
class ChannelObserver final : public webrtc::DataChannelObserver {
 public:
  ChannelObserver(AdapterSlot adapter_slot,
                  common::DataChannelKind kind,
                  webrtc::scoped_refptr<webrtc::DataChannelInterface> channel)
      : adapter_slot_(std::move(adapter_slot)),
        kind_(kind),
        channel_(std::move(channel)) {}

  void OnStateChange() override {
    auto* const adapter =
        adapter_slot_ != nullptr
            ? adapter_slot_->load(std::memory_order_acquire)
            : nullptr;
    if (adapter == nullptr || channel_ == nullptr)
      return;
    adapter->ReportDataChannelState(adapter->stamp(), kind_,
                                    TranslateChannelState(channel_->state()));
  }
  void OnMessage(const webrtc::DataBuffer& buffer) override {
    auto* const adapter =
        adapter_slot_ != nullptr
            ? adapter_slot_->load(std::memory_order_acquire)
            : nullptr;
    if (adapter == nullptr || buffer.binary || buffer.size() == 0 ||
        buffer.size() > imcodes::rd::kMaxDataMessageBytes) {
      return;
    }
    adapter->ReportDataChannelMessage(
        adapter->stamp(), kind_,
        std::string(reinterpret_cast<const char*>(buffer.data.data()),
                    buffer.data.size()));
  }

 private:
  AdapterSlot adapter_slot_;
  common::DataChannelKind kind_;
  webrtc::scoped_refptr<webrtc::DataChannelInterface> channel_;
};

// Passthrough H.264 encoder.
//
// VideoToolbox has already produced Annex-B access units, so this encoder never
// compresses anything. Its whole purpose is to be the object upstream calls
// InitEncode on, because that call is the only legitimate source of an
// EncodedImageCallback. Once it has one it builds the pinned sender and binds
// it into the session's MacosMediaSenderBinder; from then on every access unit
// travels upstream's encoded-image path, which owns packetization, RTCP, PLI
// and pacing. Nothing here implements RTP.
// Upstream requires a source object to build a track. On the H.264 path this
// project never hands it a raw frame: capture output goes to VideoToolbox and
// reaches the wire already encoded, so the source stays live and silent -- it
// exists so a track (and hence an encoder) can be created at all.
//
// On the raw path (a Mac with no hardware H.264 encoder, VP9 negotiated) it is
// the opposite: the session pushes every captured frame here (it is the route's
// RawFrameSink), the frame is converted to I420 and delivered to the track, and
// libwebrtc's own libvpx encoder compresses it and its own RTP stack sends it.
class ImcodesVideoTrackSource : public webrtc::VideoTrackSourceInterface,
                                public RawFrameSink {
 public:
  // libwebrtc creates, initialises and keeps calling a video encoder only while
  // its send stream receives frames. A silent source meant the passthrough
  // encoder was never instantiated, its sender never bound, and every access
  // unit VideoToolbox produced was dropped before the wire: the peer connected,
  // the data channels opened, and not one video byte was sent.
  //
  // So this source delivers placeholder frames -- one reused black buffer at
  // the session's encode size, a few times a second. The encoder ignores their
  // pixels; they only drive encoder setup and the Encode cadence, while the
  // real H.264 arrives through the binder.
  explicit ImcodesVideoTrackSource(std::shared_ptr<RawVideoPath> raw)
      : raw_(std::move(raw)),
        pump_([this] { Pump(); }) {}

  ~ImcodesVideoTrackSource() override { StopPump(); }

  // The pump reads the session's binder. The transport stops it when it
  // closes -- while the binder still exists -- rather than leaving it to
  // whenever libwebrtc drops its last reference to this source: a route that
  // ended while other viewers stayed on the worker had its binder freed under
  // a still-running pump (SIGABRT in configured_pixels).
  void StopPump() noexcept {
    stop_.store(true);
    if (pump_.joinable() && pump_.get_id() != std::this_thread::get_id())
      pump_.join();
  }

  // RawFrameSink. Converts the captured frame to I420 and delivers it. The
  // colour space is stated on the frame (BT.709, limited range) because that is
  // how the conversion was done; a viewer left to guess would pick by size.
  bool Push(const common::CapturedFrame& frame) override {
    if (stop_.load()) return false;
    const int width = static_cast<int>(frame.encoded_pixels.width);
    const int height = static_cast<int>(frame.encoded_pixels.height);
    if (width <= 0 || height <= 0 || (width & 1) != 0 || (height & 1) != 0)
      return false;
    webrtc::scoped_refptr<webrtc::I420Buffer> buffer =
        webrtc::I420Buffer::Create(width, height);
    if (buffer == nullptr) return false;
    I420Planes planes;
    planes.y = buffer->MutableDataY();
    planes.y_stride = buffer->StrideY();
    planes.u = buffer->MutableDataU();
    planes.u_stride = buffer->StrideU();
    planes.v = buffer->MutableDataV();
    planes.v_stride = buffer->StrideV();
    planes.width = width;
    planes.height = height;
    if (!ConvertFrameToI420(frame, planes)) return false;
    const webrtc::VideoFrame video_frame =
        webrtc::VideoFrame::Builder()
            .set_video_frame_buffer(buffer)
            .set_timestamp_us(webrtc::TimeMicros())
            .set_color_space(webrtc::ColorSpace(
                webrtc::ColorSpace::PrimaryID::kBT709,
                webrtc::ColorSpace::TransferID::kBT709,
                webrtc::ColorSpace::MatrixID::kBT709,
                webrtc::ColorSpace::RangeID::kLimited))
            .build();
    std::lock_guard lock(sinks_mutex_);
    for (auto* sink : sinks_) sink->OnFrame(video_frame);
    return true;
  }

  void AddOrUpdateSink(webrtc::VideoSinkInterface<webrtc::VideoFrame>* sink,
                       const webrtc::VideoSinkWants& wants) override {
    (void)wants;
    if (sink == nullptr) return;
    std::lock_guard lock(sinks_mutex_);
    if (std::find(sinks_.begin(), sinks_.end(), sink) == sinks_.end())
      sinks_.push_back(sink);
  }
  void RemoveSink(
      webrtc::VideoSinkInterface<webrtc::VideoFrame>* sink) override {
    std::lock_guard lock(sinks_mutex_);
    sinks_.erase(std::remove(sinks_.begin(), sinks_.end(), sink), sinks_.end());
  }
  SourceState state() const override { return kLive; }
  bool remote() const override { return false; }
  bool is_screencast() const override { return true; }
  std::optional<bool> needs_denoising() const override { return false; }
  bool GetStats(Stats* stats) override {
    (void)stats;
    return false;
  }
  void RegisterObserver(webrtc::ObserverInterface* observer) override {
    (void)observer;
  }
  void UnregisterObserver(webrtc::ObserverInterface* observer) override {
    (void)observer;
  }
  bool SupportsEncodedOutput() const override { return false; }
  void GenerateKeyFrame() override {}
  void AddEncodedSink(
      webrtc::VideoSinkInterface<webrtc::RecordableEncodedFrame>* sink)
      override {
    (void)sink;
  }
  void RemoveEncodedSink(
      webrtc::VideoSinkInterface<webrtc::RecordableEncodedFrame>* sink)
      override {
    (void)sink;
  }

 private:
  static constexpr std::chrono::milliseconds kPlaceholderInterval{66};

  void Pump() {
    webrtc::scoped_refptr<webrtc::I420Buffer> buffer;
    common::PixelSize buffer_size{};
    while (!stop_.load()) {
      std::this_thread::sleep_for(kPlaceholderInterval);
      if (stop_.load()) break;
      // On the raw path real frames flow; a black placeholder interleaved with
      // them would be encoded as a flash of black.
      if (raw_ != nullptr && raw_->raw_active()) continue;
      common::PixelSize size =
          raw_ != nullptr ? raw_->configured_pixels() : common::PixelSize{};
      // Before the session configures an encode size there is nothing real to
      // match; a small even-sized frame still lets the encoder come up.
      if (!size.IsValid()) size = common::PixelSize{640, 360};
      // Even dimensions: I420 chroma subsampling.
      size.width &= ~1U;
      size.height &= ~1U;
      if (buffer == nullptr || size.width != buffer_size.width ||
          size.height != buffer_size.height) {
        buffer = webrtc::I420Buffer::Create(static_cast<int>(size.width),
                                            static_cast<int>(size.height));
        if (buffer == nullptr) continue;
        webrtc::I420Buffer::SetBlack(buffer.get());
        buffer_size = size;
      }
      const webrtc::VideoFrame frame = webrtc::VideoFrame::Builder()
                                           .set_video_frame_buffer(buffer)
                                           .set_timestamp_us(webrtc::TimeMicros())
                                           .build();
      std::lock_guard lock(sinks_mutex_);
      for (auto* sink : sinks_) sink->OnFrame(frame);
    }
  }

  const std::shared_ptr<RawVideoPath> raw_;
  std::atomic<bool> stop_{false};
  std::mutex sinks_mutex_;
  std::vector<webrtc::VideoSinkInterface<webrtc::VideoFrame>*> sinks_;
  // Declared last: the thread must start after every member it reads exists.
  std::thread pump_;
};

// The route's RawFrameSink: forwards to the track source. Holds a reference to
// the source, so the backend clears it from the RawVideoPath when it closes.
class TrackSourceRawSink final : public RawFrameSink {
 public:
  explicit TrackSourceRawSink(
      webrtc::scoped_refptr<ImcodesVideoTrackSource> source)
      : source_(std::move(source)) {}
  bool Push(const common::CapturedFrame& frame) override {
    return source_ != nullptr && source_->Push(frame);
  }

 private:
  webrtc::scoped_refptr<ImcodesVideoTrackSource> source_;
};

common::PixelSize ResolveQualitySourcePixels(const RawVideoPath* raw,
                                             int encoder_width,
                                             int encoder_height) {
  if (raw != nullptr) {
    const common::PixelSize configured = raw->configured_pixels();
    if (configured.IsValid()) return configured;
  }
  if (encoder_width > 0 && encoder_height > 0) {
    return common::PixelSize{static_cast<std::uint32_t>(encoder_width),
                             static_cast<std::uint32_t>(encoder_height)};
  }
  return common::PixelSize{};
}

bool PrepareQualityTarget(const AdapterSlot& adapter_slot,
                          const RawVideoPath* raw, int encoder_width,
                          int encoder_height, std::uint32_t target_bps,
                          std::uint32_t& last_target_bps,
                          common::PixelSize& last_source_pixels,
                          MacosTransportSessionAdapter** out_adapter,
                          common::QualityTarget* out_target) {
  auto* const adapter =
      adapter_slot != nullptr
          ? adapter_slot->load(std::memory_order_acquire)
          : nullptr;
  const common::PixelSize source_pixels =
      ResolveQualitySourcePixels(raw, encoder_width, encoder_height);
  if (adapter == nullptr || !source_pixels.IsValid()) return false;
  if (target_bps == 0 ||
      (target_bps == last_target_bps &&
       source_pixels.width == last_source_pixels.width &&
       source_pixels.height == last_source_pixels.height)) {
    return false;
  }
  last_target_bps = target_bps;
  last_source_pixels = source_pixels;
  *out_adapter = adapter;
  *out_target = common::QualityTarget{target_bps, source_pixels};
  return true;
}

void ReleaseEncoderOwnership(const std::shared_ptr<RawVideoPath>& raw,
                             RawVideoPath::EncoderOwnerToken& token) {
  if (raw != nullptr && token != RawVideoPath::kNoEncoderOwner) {
    raw->ClearEncoderFacts(token);
  }
  token = RawVideoPath::kNoEncoderOwner;
}

class PassthroughH264Encoder final : public webrtc::VideoEncoder {
 public:
  PassthroughH264Encoder(std::shared_ptr<MediaBinderHandle> binder_handle,
                         std::shared_ptr<RawVideoPath> raw,
                         AdapterSlot adapter_slot)
      : binder_handle_(std::move(binder_handle)),
        raw_(std::move(raw)),
        adapter_slot_(std::move(adapter_slot)) {}

  ~PassthroughH264Encoder() override {
    // Token-scoped: libwebrtc may build the replacement encoder before
    // destroying this one, and detaching the successor here would silently end
    // media for the session. Guard via MediaBinderHandle in case the session
    // already destroyed MacosMediaSenderBinder ahead of adapter teardown.
    if (binder_handle_ != nullptr && binding_ != kInvalidMediaSenderBinding) {
      binder_handle_->WithBinder([this](MacosMediaSenderBinder* binder_) {
        if (binder_ != nullptr) binder_->Unbind(binding_);
      });
    }
    ReleaseEncoderOwnership(raw_, encoder_owner_token_);
  }

  int32_t InitEncode(const webrtc::VideoCodec* codec_settings,
                     const webrtc::VideoEncoder::Settings& settings) override {
    (void)settings;
    if (codec_settings == nullptr || codec_settings->width <= 0 ||
        codec_settings->height <= 0) {
      return WEBRTC_VIDEO_CODEC_ERR_PARAMETER;
    }
    source_width_ = codec_settings->width;
    source_height_ = codec_settings->height;
    last_target_bps_ = 0;
    last_source_pixels_ = {};
    if (raw_ != nullptr) {
      // Claim active encoder ownership without overwriting the SDP candidate so
      // repeat negotiations reusing this encoder keep routing H.264 frames.
      RawEncoderFacts facts;
      facts.codec = NegotiatedVideoCodec::kH264;
      facts.width = static_cast<std::uint32_t>(source_width_);
      facts.height = static_cast<std::uint32_t>(source_height_);
      encoder_owner_token_ =
          raw_->SetEncoderFacts(encoder_owner_token_, std::move(facts));
    }
    return WEBRTC_VIDEO_CODEC_OK;
  }

  int32_t RegisterEncodeCompleteCallback(
      webrtc::EncodedImageCallback* callback) override {
    if (binder_handle_ == nullptr)
      return WEBRTC_VIDEO_CODEC_ERROR;
    if (callback == nullptr) {
      // Upstream is detaching THIS encoder. Unbind so a later Submit cannot
      // reach a dead callback -- but only if this encoder still owns the
      // binding.
      binder_handle_->WithBinder([this](MacosMediaSenderBinder* binder_) {
        if (binder_ != nullptr) binder_->Unbind(binding_);
      });
      binding_ = kInvalidMediaSenderBinding;
      return WEBRTC_VIDEO_CODEC_OK;
    }
    auto sender = CreatePinnedLibwebrtcH264Sender(callback);
    if (sender == nullptr)
      return WEBRTC_VIDEO_CODEC_ERROR;
    const MediaSenderBindingId binding = binder_handle_->WithBinder(
        [&](MacosMediaSenderBinder* binder_) -> MediaSenderBindingId {
          if (binder_ == nullptr) return kInvalidMediaSenderBinding;
          return binder_->Bind(std::move(sender));
        });
    if (binding == kInvalidMediaSenderBinding)
      return WEBRTC_VIDEO_CODEC_ERROR;
    binding_ = binding;
    return WEBRTC_VIDEO_CODEC_OK;
  }

  int32_t Release() override {
    if (binder_handle_ != nullptr && binding_ != kInvalidMediaSenderBinding) {
      binder_handle_->WithBinder([this](MacosMediaSenderBinder* binder_) {
        if (binder_ != nullptr) binder_->Unbind(binding_);
      });
    }
    binding_ = kInvalidMediaSenderBinding;
    ReleaseEncoderOwnership(raw_, encoder_owner_token_);
    return WEBRTC_VIDEO_CODEC_OK;
  }

  // No raw frame ever reaches this encoder: the capture path feeds the session,
  // which submits already-encoded access units through the binder. A raw frame
  // arriving here would mean a second, unintended media path exists.
  int32_t Encode(
      const webrtc::VideoFrame& frame,
      const std::vector<webrtc::VideoFrameType>* frame_types) override {
    (void)frame;
    (void)frame_types;
    return WEBRTC_VIDEO_CODEC_OK;
  }

  void SetRates(const RateControlParameters& parameters) override {
    MacosTransportSessionAdapter* adapter = nullptr;
    common::QualityTarget target;
    if (PrepareQualityTarget(adapter_slot_, raw_.get(), source_width_,
                             source_height_, parameters.bitrate.get_sum_bps(),
                             last_target_bps_, last_source_pixels_, &adapter,
                             &target)) {
      adapter->ReportQualityTarget(adapter->stamp(), target);
    }
  }

  EncoderInfo GetEncoderInfo() const override {
    EncoderInfo info;
    info.implementation_name = "imcodes-videotoolbox-passthrough";
    info.is_hardware_accelerated = true;
    info.supports_native_handle = false;
    return info;
  }

 private:
  std::shared_ptr<MediaBinderHandle> binder_handle_;
  std::shared_ptr<RawVideoPath> raw_;
  RawVideoPath::EncoderOwnerToken encoder_owner_token_ =
      RawVideoPath::kNoEncoderOwner;
  // This encoder's own binding, so its teardown can never detach another's.
  MediaSenderBindingId binding_ = kInvalidMediaSenderBinding;
  AdapterSlot adapter_slot_;
  int source_width_ = 0;
  int source_height_ = 0;
  std::uint32_t last_target_bps_ = 0;
  common::PixelSize last_source_pixels_{};
};

// The Mac only sends video; it never decodes any. The media engine still needs
// a decoder factory, and the builtin one is not part of this SDK.
class NoVideoDecoderFactory final : public webrtc::VideoDecoderFactory {
 public:
  std::vector<webrtc::SdpVideoFormat> GetSupportedFormats() const override {
    return {};
  }
  std::unique_ptr<webrtc::VideoDecoder> Create(
      const webrtc::Environment& /*env*/,
      const webrtc::SdpVideoFormat& /*format*/) override {
    return nullptr;
  }
};

inline constexpr int kAudioSenderMaxBitrateBps = 128'000;

void ApplyAudioSenderBitrateLimit(webrtc::PeerConnectionInterface& peer,
                                  int max_bitrate_bps) {
  for (const auto& sender : peer.GetSenders()) {
    if (!sender->track() ||
        sender->track()->kind() !=
            webrtc::MediaStreamTrackInterface::kAudioKind) {
      continue;
    }
    webrtc::RtpParameters parameters = sender->GetParameters();
    for (webrtc::RtpEncodingParameters& encoding : parameters.encodings) {
      encoding.max_bitrate_bps = max_bitrate_bps;
    }
    if (!parameters.encodings.empty()) {
      (void)sender->SetParameters(parameters);
    }
  }
}

// libwebrtc's own libvpx encoder (VP9/VP8), wrapped for two jobs and nothing else.
//
// Everything about producing and sending the video -- encoding, packetization,
// RTCP, pacing, congestion control -- is upstream's. This wrapper only
//   * forwards every VideoEncoder call to the libvpx encoder it owns, and
//   * taps what upstream already decides: the target bitrate (SetRates) is
//     reported to the session exactly as the H.264 passthrough encoder does, so
//     the quality ladder (and with it the capture size) keeps following the
//     network; and the size of each encoded image is added to the media-progress
//     counter, so the transport watchdog reads a healthy stream as healthy.
class RawCodecEncoder final : public webrtc::VideoEncoder {
 public:
  RawCodecEncoder(std::unique_ptr<webrtc::VideoEncoder> inner,
                  std::shared_ptr<RawVideoPath> raw,
                  AdapterSlot adapter_slot,
                  NegotiatedVideoCodec codec)
      : inner_(std::move(inner)),
        raw_(std::move(raw)),
        adapter_slot_(std::move(adapter_slot)),
        codec_(codec) {}

  ~RawCodecEncoder() override {
    ReleaseEncoderOwnership(raw_, encoder_owner_token_);
  }

  void SetFecControllerOverride(
      webrtc::FecControllerOverride* fec_controller_override) override {
    inner_->SetFecControllerOverride(fec_controller_override);
  }

  int InitEncode(const webrtc::VideoCodec* codec_settings,
                 const webrtc::VideoEncoder::Settings& settings) override {
    if (codec_settings != nullptr) {
      source_width_ = codec_settings->width;
      source_height_ = codec_settings->height;
    }
    last_target_bps_ = 0;
    last_source_pixels_ = {};
    // The thread cap (raw_codec_policy.h): libwebrtc sizes the encoder's thread
    // pool from the core count it is given.
    webrtc::VideoEncoder::Settings capped = settings;
    capped.number_of_cores = RawEncoderCoreBudget(settings.number_of_cores);
    const int result = inner_->InitEncode(codec_settings, capped);
    if (result == WEBRTC_VIDEO_CODEC_OK && raw_ != nullptr) {
      // What actually came up, for the viewer's status bar, routing, and log.
      RawEncoderFacts facts;
      facts.codec = codec_;
      facts.implementation = inner_->GetEncoderInfo().implementation_name;
      facts.cores = capped.number_of_cores;
      facts.width = static_cast<std::uint32_t>(std::max(0, source_width_));
      facts.height = static_cast<std::uint32_t>(std::max(0, source_height_));
      encoder_owner_token_ =
          raw_->SetEncoderFacts(encoder_owner_token_, std::move(facts));
    }
    return result;
  }

  int32_t RegisterEncodeCompleteCallback(
      webrtc::EncodedImageCallback* callback) override {
    counting_callback_.downstream = callback;
    counting_callback_.raw = raw_.get();
    return inner_->RegisterEncodeCompleteCallback(
        callback != nullptr ? &counting_callback_ : nullptr);
  }

  int32_t Release() override {
    ReleaseEncoderOwnership(raw_, encoder_owner_token_);
    return inner_->Release();
  }

  int32_t Encode(
      const webrtc::VideoFrame& frame,
      const std::vector<webrtc::VideoFrameType>* frame_types) override {
    return inner_->Encode(frame, frame_types);
  }

  void SetRates(const RateControlParameters& parameters) override {
    inner_->SetRates(parameters);
    MacosTransportSessionAdapter* adapter = nullptr;
    common::QualityTarget target;
    if (PrepareQualityTarget(adapter_slot_, raw_.get(), source_width_,
                             source_height_, parameters.bitrate.get_sum_bps(),
                             last_target_bps_, last_source_pixels_, &adapter,
                             &target)) {
      adapter->ReportQualityTarget(adapter->stamp(), target);
    }
  }

  void OnPacketLossRateUpdate(float packet_loss_rate) override {
    inner_->OnPacketLossRateUpdate(packet_loss_rate);
  }
  void OnRttUpdate(int64_t rtt_ms) override { inner_->OnRttUpdate(rtt_ms); }
  void OnLossNotification(const LossNotification& loss_notification) override {
    inner_->OnLossNotification(loss_notification);
  }
  EncoderInfo GetEncoderInfo() const override { return inner_->GetEncoderInfo(); }

 private:
  class CountingCallback final : public webrtc::EncodedImageCallback {
   public:
    Result OnEncodedImage(
        const webrtc::EncodedImage& encoded_image,
        const webrtc::CodecSpecificInfo* codec_specific_info) override {
      if (raw != nullptr) raw->AddAcceptedBytes(encoded_image.size());
      return downstream != nullptr
                 ? downstream->OnEncodedImage(encoded_image, codec_specific_info)
                 : Result(Result::ERROR_SEND_FAILED);
    }
    void OnFrameDropped(uint32_t rtp_timestamp, int spatial_id,
                        bool is_end_of_temporal_unit) override {
      if (downstream != nullptr)
        downstream->OnFrameDropped(rtp_timestamp, spatial_id,
                                   is_end_of_temporal_unit);
    }
    webrtc::EncodedImageCallback* downstream = nullptr;
    RawVideoPath* raw = nullptr;
  };

  std::unique_ptr<webrtc::VideoEncoder> inner_;
  std::shared_ptr<RawVideoPath> raw_;
  RawVideoPath::EncoderOwnerToken encoder_owner_token_ =
      RawVideoPath::kNoEncoderOwner;
  AdapterSlot adapter_slot_;
  const NegotiatedVideoCodec codec_;
  CountingCallback counting_callback_;
  int source_width_ = 0;
  int source_height_ = 0;
  std::uint32_t last_target_bps_ = 0;
  common::PixelSize last_source_pixels_{};
};

class PassthroughH264EncoderFactory final : public webrtc::VideoEncoderFactory {
 public:
  PassthroughH264EncoderFactory(
      std::shared_ptr<MediaBinderHandle> binder_handle,
      std::shared_ptr<RawVideoPath> raw,
      AdapterSlot adapter_slot)
      : binder_handle_(std::move(binder_handle)),
        raw_(std::move(raw)),
        adapter_slot_(std::move(adapter_slot)) {}

  bool raw_codecs_allowed() const {
    return raw_ != nullptr && raw_->raw_codecs_allowed();
  }

  std::vector<webrtc::SdpVideoFormat> GetSupportedFormats() const override {
    webrtc::SdpVideoFormat h264("H264");
    h264.parameters["level-asymmetry-allowed"] = "1";
    h264.parameters["packetization-mode"] = "1";
    h264.parameters["profile-level-id"] = "42e01f";
    // Only a Mac with no hardware H.264 encoder also offers the codecs libwebrtc
    // encodes itself. Every other Mac advertises exactly one format, as before:
    // advertising more would let SDP negotiate a codec this project cannot
    // actually produce.
    if (!raw_codecs_allowed()) return {h264};
    return {webrtc::SdpVideoFormat::VP9Profile0(), webrtc::SdpVideoFormat::VP8(),
            h264};
  }

  std::unique_ptr<webrtc::VideoEncoder> Create(
      const webrtc::Environment& env,
      const webrtc::SdpVideoFormat& format) override {
    if (raw_codecs_allowed()) {
      std::unique_ptr<webrtc::VideoEncoder> inner;
      NegotiatedVideoCodec codec = NegotiatedVideoCodec::kUnknown;
      if (format.name == "VP9") {
        inner = webrtc::CreateVp9Encoder(env, {});
        codec = NegotiatedVideoCodec::kVp9;
      } else if (format.name == "VP8") {
        inner = webrtc::CreateVp8Encoder(env, {});
        codec = NegotiatedVideoCodec::kVp8;
      }
      if (inner != nullptr) {
        return std::make_unique<RawCodecEncoder>(
            std::move(inner), raw_, adapter_slot_, codec);
      }
    }
    return std::make_unique<PassthroughH264Encoder>(binder_handle_, raw_,
                                                    adapter_slot_);
  }

 private:
  std::shared_ptr<MediaBinderHandle> binder_handle_;
  std::shared_ptr<RawVideoPath> raw_;
  AdapterSlot adapter_slot_;
};

// One negotiation attempt, shared by the three upstream observers.
//
// Held by shared_ptr because upstream may invoke an observer after the waiting
// caller has already timed out or been cancelled; the state must outlive the
// wait rather than be freed under a live callback.
struct NegotiationState {
  std::mutex mutex;
  std::condition_variable done;
  bool finished = false;
  bool succeeded = false;
  bool cancelled = false;
  bool reprioritize_answer = false;
  std::string answer_sdp;
  webrtc::scoped_refptr<webrtc::PeerConnectionInterface> peer;
  // Run on the signaling thread, between SetRemoteDescription and CreateAnswer:
  // choose the codec order this node answers in.
  std::function<void(webrtc::PeerConnectionInterface&)> prepare_answer;
  // Run with the produced answer, BEFORE SetLocalDescription: from then on
  // libwebrtc may start the send stream, and the session must already know which
  // codec its frames are for.
  std::function<void(const std::string&)> on_answer;

  void Fail() {
    {
      std::lock_guard lock(mutex);
      if (finished)
        return;
      finished = true;
      succeeded = false;
    }
    done.notify_all();
  }

  void Succeed(std::string sdp) {
    {
      std::lock_guard lock(mutex);
      if (finished)
        return;
      finished = true;
      succeeded = true;
      answer_sdp = std::move(sdp);
    }
    done.notify_all();
  }

  void Cancel() {
    {
      std::lock_guard lock(mutex);
      cancelled = true;
      finished = true;
      succeeded = false;
    }
    done.notify_all();
  }
};

// Not `final`: upstream wraps these with make_ref_counted, which derives from
// the observer type.
class SetLocalObserver : public webrtc::SetLocalDescriptionObserverInterface {
 public:
  SetLocalObserver(std::shared_ptr<NegotiationState> state, std::string answer)
      : state_(std::move(state)), answer_(std::move(answer)) {}

  void OnSetLocalDescriptionComplete(webrtc::RTCError error) override {
    if (state_ == nullptr)
      return;
    if (!error.ok()) {
      state_->Fail();
      return;
    }
    state_->Succeed(std::move(answer_));
  }

 private:
  std::shared_ptr<NegotiationState> state_;
  std::string answer_;
};

class CreateAnswerObserver : public webrtc::CreateSessionDescriptionObserver {
 public:
  explicit CreateAnswerObserver(std::shared_ptr<NegotiationState> state)
      : state_(std::move(state)) {}

  void OnSuccess(webrtc::SessionDescriptionInterface* desc) override {
    // Ownership of `desc` transfers here.
    std::unique_ptr<webrtc::SessionDescriptionInterface> answer(desc);
    if (state_ == nullptr || answer == nullptr) {
      if (state_ != nullptr)
        state_->Fail();
      return;
    }
    std::string serialized;
    if (!answer->ToString(&serialized) || serialized.empty()) {
      state_->Fail();
      return;
    }
    webrtc::scoped_refptr<webrtc::PeerConnectionInterface> peer;
    std::function<void(const std::string&)> on_answer;
    bool reprioritize_answer = false;
    {
      std::lock_guard lock(state_->mutex);
      if (state_->finished)
        return;
      peer = state_->peer;
      on_answer = state_->on_answer;
      reprioritize_answer = state_->reprioritize_answer;
    }
    if (peer == nullptr) {
      state_->Fail();
      return;
    }
    if (reprioritize_answer) {
      std::string reordered =
          ReorderAnswerVideoCodecs(serialized, /*raw_allowed=*/true);
      if (reordered != serialized) {
        webrtc::SdpParseError parse_error;
        std::unique_ptr<webrtc::SessionDescriptionInterface> reparsed =
            webrtc::CreateSessionDescription(webrtc::SdpType::kAnswer,
                                             reordered, &parse_error);
        if (reparsed != nullptr) {
          answer = std::move(reparsed);
          serialized = std::move(reordered);
        }
      }
    }
    if (on_answer) on_answer(serialized);
    peer->SetLocalDescription(std::move(answer),
                              webrtc::make_ref_counted<SetLocalObserver>(
                                  state_, std::move(serialized)));
  }

  void OnFailure(webrtc::RTCError /*error*/) override {
    if (state_ != nullptr)
      state_->Fail();
  }

 private:
  std::shared_ptr<NegotiationState> state_;
};

class SetRemoteObserver : public webrtc::SetRemoteDescriptionObserverInterface {
 public:
  explicit SetRemoteObserver(std::shared_ptr<NegotiationState> state)
      : state_(std::move(state)) {}

  void OnSetRemoteDescriptionComplete(webrtc::RTCError error) override {
    if (state_ == nullptr)
      return;
    if (!error.ok()) {
      state_->Fail();
      return;
    }
    webrtc::scoped_refptr<webrtc::PeerConnectionInterface> peer;
    std::function<void(webrtc::PeerConnectionInterface&)> prepare_answer;
    {
      std::lock_guard lock(state_->mutex);
      if (state_->finished)
        return;
      peer = state_->peer;
      prepare_answer = state_->prepare_answer;
    }
    if (peer == nullptr) {
      state_->Fail();
      return;
    }
    if (prepare_answer) prepare_answer(*peer);
    peer->CreateAnswer(
        webrtc::make_ref_counted<CreateAnswerObserver>(state_).release(),
        webrtc::PeerConnectionInterface::RTCOfferAnswerOptions());
  }

 private:
  std::shared_ptr<NegotiationState> state_;
};

// Puts the codecs this node can produce in answer order (VP9, VP8, H.264, then
// the RTX/RED/FEC entries), so the answer -- and with it the codec libwebrtc
// sends -- is VP9 whenever the offer carries it. Only called for a Mac with no
// hardware H.264 encoder; any other node never touches codec preferences.
//
// A refusal is not fatal: without preferences libwebrtc answers in the offer's
// order, which is H.264 first, i.e. the path that worked before this existed.
void ApplyRawCodecAnswerOrder(webrtc::PeerConnectionInterface& peer,
                              webrtc::PeerConnectionFactoryInterface& factory) {
  const std::vector<webrtc::RtpCodecCapability> capabilities =
      factory.GetRtpSenderCapabilities(webrtc::MediaType::VIDEO).codecs;
  // Sort positions, then copy-construct in that order: a capability has no usable
  // copy assignment, which an element sort would need.
  std::vector<std::size_t> order(capabilities.size());
  for (std::size_t i = 0; i < order.size(); ++i) order[i] = i;
  SortByAnswerPreference(
      order, [&](std::size_t index) { return capabilities[index].name; },
      /*raw_allowed=*/true);
  std::vector<webrtc::RtpCodecCapability> codecs;
  codecs.reserve(order.size());
  for (const std::size_t index : order) codecs.push_back(capabilities[index]);
  for (const auto& transceiver : peer.GetTransceivers()) {
    if (transceiver->media_type() != webrtc::MediaType::VIDEO) continue;
    if (!transceiver->SetCodecPreferences(codecs).ok()) {
      std::fprintf(stderr,
                   "macos_remote_desktop_transport_codec_preferences_refused\n");
    }
  }
}

// Upper bound on one negotiation. Long enough for a real DTLS/ICE-capable
// peer on a slow link, short enough that a peer which never answers cannot
// hold the single-threaded worker dispatch indefinitely.
inline constexpr int kNegotiationTimeoutMs = 10'000;

// A late stats callback owns only its isolated sample state, never the backend.
struct TrafficState {
  std::mutex mutex;
  bool in_flight = false;
  std::vector<imcodes::rd::TrafficSample> samples;
};
class TrafficObserver : public webrtc::RTCStatsCollectorCallback {
 public:
  explicit TrafficObserver(std::shared_ptr<TrafficState> state) : state_(std::move(state)) {}
  void OnStatsDelivered(const webrtc::scoped_refptr<const webrtc::RTCStatsReport>& report) override {
    std::lock_guard lock(state_->mutex);
    if (report) state_->samples = imcodes::rd::ReadTrafficStats(*report);
    state_->in_flight = false;
  }
 private:
  const std::shared_ptr<TrafficState> state_;
};

class PinnedLibwebrtcTransportBackend final
    : public MacosPeerConnectionBackend,
      public webrtc::PeerConnectionObserver {
 public:
  PinnedLibwebrtcTransportBackend() = default;
  std::vector<imcodes::rd::TrafficSample> SampleTraffic() override {
    webrtc::scoped_refptr<webrtc::PeerConnectionInterface> peer;
    std::shared_ptr<TrafficState> state;
    { std::lock_guard lock(mutex_); peer = peer_; state = traffic_; }
    if (!peer || state == nullptr) return {};
    std::vector<imcodes::rd::TrafficSample> samples;
    bool collect = false;
    {
      std::lock_guard lock(state->mutex);
      samples = state->samples;
      if (!state->in_flight) { state->in_flight = true; collect = true; }
    }
    if (collect) peer->GetStats(webrtc::make_ref_counted<TrafficObserver>(state).get());
    return samples;
  }


  ~PinnedLibwebrtcTransportBackend() override { Close(); }

  void BindAdapter(MacosTransportSessionAdapter* adapter) noexcept override {
    std::lock_guard lock(mutex_);
    if (closed_) return;
    adapter_ = adapter;
    adapter_slot_->store(adapter, std::memory_order_release);
  }

  void BindMediaSender(MacosMediaSenderBinder* binder) noexcept override {
    std::lock_guard lock(mutex_);
    if (closed_) return;
    media_binder_ = binder;
    media_binder_handle_ = binder != nullptr ? binder->handle() : nullptr;
    raw_video_ = binder != nullptr ? binder->raw_video() : nullptr;
  }

  bool Open(const MacosTransportBackendConfiguration& configuration) override {
    std::lock_guard lock(mutex_);
    if (closed_ || adapter_ == nullptr || peer_ != nullptr)
      return false;

    traffic_ = std::make_shared<TrafficState>();
    signaling_thread_ = webrtc::Thread::Create();
    if (signaling_thread_ == nullptr || !signaling_thread_->Start()) {
      signaling_thread_.reset();
      return false;
    }
    // A media sender must exist before the factory is built: the factory owns
    // the encoder factory, and the encoder is what produces the callback the
    // binder needs. Without it there is no media path at all, which is a
    // failure rather than a view-only degrade.
    if (media_binder_ == nullptr) {
      signaling_thread_->Stop();
      signaling_thread_.reset();
      return false;
    }
    if (raw_video_ == nullptr || media_binder_handle_ == nullptr) {
      signaling_thread_->Stop();
      signaling_thread_.reset();
      return false;
    }

    webrtc::PeerConnectionFactoryDependencies factory_dependencies;
    factory_dependencies.signaling_thread = signaling_thread_.get();
    // Exactly one encoder factory, advertising exactly one H.264 format. This
    // is the single upstream media path; there is no second packetizer.
    factory_dependencies.video_encoder_factory =
        std::make_unique<PassthroughH264EncoderFactory>(
            media_binder_handle_, raw_video_, adapter_slot_);
    // WITH a media engine. Without EnableMedia the factory is signaling and
    // data only, and libwebrtc refuses any offer carrying a video section:
    // "Not configured for media (UNSUPPORTED_OPERATION)". Every macOS session
    // failed at its first OFFER. The Windows worker has always enabled it.
    factory_dependencies.video_decoder_factory =
        std::make_unique<NoVideoDecoderFactory>();
    if (audio_buffer_ != nullptr) {
      audio_buffer_->SetEnabled(audio_enabled_.load(std::memory_order_acquire));
    }
    audio_device_module_ =
        webrtc::make_ref_counted<imcodes::rd::LoopbackAudioDeviceModule>(
            audio_buffer_);
    factory_dependencies.adm = audio_device_module_;
    factory_dependencies.audio_encoder_factory =
        webrtc::CreateBuiltinAudioEncoderFactory();
    factory_dependencies.audio_decoder_factory =
        webrtc::CreateBuiltinAudioDecoderFactory();
    webrtc::EnableMedia(factory_dependencies);
    factory_ = webrtc::CreateModularPeerConnectionFactory(
        std::move(factory_dependencies));
    if (factory_ == nullptr) {
      signaling_thread_->Stop();
      signaling_thread_.reset();
      return false;
    }

    webrtc::PeerConnectionInterface::RTCConfiguration rtc_configuration;
    rtc_configuration.sdp_semantics = webrtc::SdpSemantics::kUnifiedPlan;
    for (const auto& server : configuration.ice_servers) {
      webrtc::PeerConnectionInterface::IceServer ice_server;
      ice_server.urls.push_back(server.uri);
      ice_server.username = server.username;
      ice_server.password = server.credential;
      rtc_configuration.servers.push_back(std::move(ice_server));
    }

    webrtc::PeerConnectionDependencies peer_dependencies(this);
    auto created = factory_->CreatePeerConnectionOrError(
        rtc_configuration, std::move(peer_dependencies));
    if (!created.ok()) {
      factory_ = nullptr;
      signaling_thread_->Stop();
      signaling_thread_.reset();
      return false;
    }
    peer_ = created.MoveValue();

    // The track is what makes upstream instantiate an encoder and therefore
    // produce the EncodedImageCallback. Without AddTrack the passthrough
    // encoder is never created and the binder never binds.
    auto source = webrtc::make_ref_counted<ImcodesVideoTrackSource>(raw_video_);
    video_source_ = source;
    bool sink_bound = false;
    if (media_binder_handle_ != nullptr) {
      media_binder_handle_->WithBinder([&](MacosMediaSenderBinder* live_binder) {
        if (live_binder == nullptr || media_binder_ == nullptr) return;
        media_binder_->raw_video()->SetSink(
            std::make_shared<TrackSourceRawSink>(source));
        sink_bound = true;
      });
    }
    if (!sink_bound) {
      CloseLocked();
      return false;
    }
    video_track_ = factory_->CreateVideoTrack(source, "imcodes-screen");
    if (video_track_ == nullptr) {
      CloseLocked();
      return false;
    }
    auto added = peer_->AddTrack(video_track_, {"imcodes-remote-desktop"});
    if (!added.ok()) {
      CloseLocked();
      return false;
    }
    // State the stream's bounds before negotiation, as Windows does: left
    // unset, libwebrtc holds the whole stream to 2.5 Mbps. The viewer's own
    // ceiling is the estimator bound (ApplyBitrate), never this.
    if (!imcodes::rd::ApplyVideoSenderBitrateLimits(
            *peer_, imcodes::rd::kMinVideoBitrateBps,
            imcodes::rd::kMaxViewerVideoBitrateBps)) {
      CloseLocked();
      return false;
    }

    audio_source_ =
        factory_->CreateAudioSource(imcodes::rd::MakeDesktopAudioOptions());
    if (audio_source_ != nullptr) {
      audio_track_ =
          factory_->CreateAudioTrack("imcodes-audio", audio_source_.get());
      if (audio_track_ != nullptr) {
        audio_track_->set_enabled(
            audio_enabled_.load(std::memory_order_acquire));
        auto audio_added =
            peer_->AddTrack(audio_track_, {"imcodes-remote-desktop"});
        if (audio_added.ok()) {
          ApplyAudioSenderBitrateLimit(*peer_, kAudioSenderMaxBitrateBps);
        }
      }
    }

    // The browser is the offerer and creates the three negotiated channels.
    // Creating matching local channels here produces duplicates with different
    // SCTP ids and leaves the browser's payloads attached to ignored channels.
    return true;
  }

  // Lock discipline: `mutex_` guards only these members. It is never held
  // across a PeerConnection or DataChannel call. Those are proxies that block
  // until the signaling thread runs them, and the signaling thread takes
  // `mutex_` itself in OnDataChannel -- holding it across a proxy call
  // deadlocks the worker.
  bool AddRemoteIceCandidate(const common::IceCandidate& candidate) override {
    const auto peer = CurrentPeer();
    if (peer == nullptr)
      return false;
    webrtc::SdpParseError parse_error;
    std::unique_ptr<webrtc::IceCandidateInterface> parsed(
        webrtc::CreateIceCandidate(candidate.media_id, 0, candidate.candidate,
                                   &parse_error));
    if (parsed == nullptr)
      return false;
    // One candidate the peer cannot use (an address family it has no route
    // for, a stale generation) is not a transport failure. Browsers skip such
    // candidates and connect on the others; ending the session here would turn
    // any single unusable address into a dead route.
    (void)peer->AddIceCandidate(parsed.get());
    return true;
  }

  // Local candidates are produced by upstream ICE and surfaced through
  // OnIceCandidate; there is nothing to push down here. Reporting success for
  // a well-formed candidate keeps the adapter's contract total without
  // pretending this backend can inject one.
  bool EmitLocalIceCandidate(const common::IceCandidate& candidate) override {
    std::lock_guard lock(mutex_);
    return peer_ != nullptr && !candidate.candidate.empty();
  }

  bool SendDataChannel(common::DataChannelKind channel,
                       std::string_view payload) override {
    if (payload.empty() || payload.size() > imcodes::rd::kMaxDataMessageBytes)
      return false;
    webrtc::scoped_refptr<webrtc::DataChannelInterface> handle;
    {
      std::lock_guard lock(mutex_);
      if (peer_ == nullptr)
        return false;
      for (const auto& entry : channels_) {
        if (entry.kind == channel && entry.handle != nullptr) {
          handle = entry.handle;
          break;
        }
      }
    }
    if (handle == nullptr ||
        handle->state() != webrtc::DataChannelInterface::kOpen ||
        handle->buffered_amount() > 256 * 1024) {
      return false;
    }
    return handle->Send(webrtc::DataBuffer(std::string(payload)));
  }

  bool ApplyBitrate(std::uint32_t min_bps,
                    std::uint32_t start_bps,
                    std::uint32_t max_bps) override {
    const auto peer = CurrentPeer();
    if (peer == nullptr)
      return false;
    webrtc::BitrateSettings settings;
    settings.min_bitrate_bps = static_cast<int>(min_bps);
    // 0 leaves the running estimate alone (a ceiling change, not a reseed).
    if (start_bps > 0)
      settings.start_bitrate_bps = static_cast<int>(start_bps);
    settings.max_bitrate_bps = static_cast<int>(max_bps);
    return peer->SetBitrate(settings).ok();
  }

  void SetAudioEnabled(bool enabled) noexcept override {
    audio_enabled_.store(enabled, std::memory_order_release);
    if (audio_buffer_ != nullptr && audio_buffer_->enabled() != enabled) {
      audio_buffer_->SetEnabled(enabled);
    }
    webrtc::scoped_refptr<webrtc::AudioTrackInterface> track;
    {
      std::lock_guard lock(mutex_);
      track = audio_track_;
    }
    if (track != nullptr) {
      track->set_enabled(enabled);
    }
  }

  std::shared_ptr<imcodes::rd::AudioLoopbackBuffer> AudioBuffer()
      const noexcept override {
    return audio_buffer_;
  }

  void CloseDataChannel(common::DataChannelKind channel) noexcept override {
    std::vector<webrtc::scoped_refptr<webrtc::DataChannelInterface>> handles;
    {
      std::lock_guard lock(mutex_);
      for (auto& entry : channels_) {
        if (entry.kind != channel || entry.handle == nullptr)
          continue;
        handles.push_back(std::move(entry.handle));
        entry.handle = nullptr;
      }
    }
    for (auto& handle : handles) {
      handle->UnregisterObserver();
      handle->Close();
    }
  }

  [[nodiscard]] bool NegotiateOffer(std::string_view offer_sdp,
                                    std::string* answer_sdp) override {
    if (answer_sdp == nullptr)
      return false;
    auto state = std::make_shared<NegotiationState>();
    bool reprioritize_offer = false;
    {
      std::lock_guard lock(mutex_);
      if (closed_ || peer_ == nullptr)
        return false;
      // One at a time. A second offer while one is outstanding would race two
      // SetLocalDescription chains onto the same peer.
      if (negotiation_ != nullptr)
        return false;
      state->peer = peer_;
      negotiation_ = state;
      if (raw_video() != nullptr) {
        const std::shared_ptr<RawVideoPath> raw = raw_video();
        // Both hooks exist for every route; only a Mac that may send a raw codec
        // changes the offer/answer order. The negotiated codec is recorded for
        // every route, so the session knows H.264 from "not negotiated yet".
        if (raw->raw_codecs_allowed() && factory_ != nullptr) {
          state->prepare_answer =
              [factory = factory_](webrtc::PeerConnectionInterface& peer) {
                ApplyRawCodecAnswerOrder(peer, *factory);
              };
          state->reprioritize_answer = true;
          reprioritize_offer = true;
        }
        state->on_answer = [raw](const std::string& answer) {
          raw->SetNegotiatedCodec(ParseAnsweredVideoCodec(answer));
        };
      }
    }

    // Reorder inbound Offer m=video payload types before SetRemoteDescription so
    // libwebrtc's VideoSendChannel selects VP9/VP8 as send_codecs[0] even when
    // the browser sends an H.264-first Offer (setCodecPreferences([H264,...])).
    std::string reordered_offer_sdp;
    std::string_view effective_offer_sdp = offer_sdp;
    if (reprioritize_offer) {
      reordered_offer_sdp =
          ReorderAnswerVideoCodecs(offer_sdp, /*raw_allowed=*/true);
      effective_offer_sdp = reordered_offer_sdp;
    }

    webrtc::SdpParseError parse_error;
    std::unique_ptr<webrtc::SessionDescriptionInterface> offer =
        webrtc::CreateSessionDescription(webrtc::SdpType::kOffer,
                                         effective_offer_sdp, &parse_error);
    if (offer == nullptr) {
      ClearNegotiation(state);
      return false;
    }

    state->peer->SetRemoteDescription(
        std::move(offer), webrtc::make_ref_counted<SetRemoteObserver>(state));

    bool succeeded = false;
    std::string produced;
    {
      std::unique_lock lock(state->mutex);
      // Bounded: upstream runs the chain on its signaling thread and a peer
      // that never completes must not wedge the single-threaded dispatch that
      // is blocked here. Close() also trips `finished` through Cancel().
      const bool settled = state->done.wait_for(
          lock, std::chrono::milliseconds(kNegotiationTimeoutMs),
          [&state] { return state->finished; });
      succeeded = settled && state->succeeded && !state->cancelled;
      if (succeeded)
        produced = state->answer_sdp;
    }

    ClearNegotiation(state);
    if (!succeeded || produced.empty())
      return false;
    *answer_sdp = std::move(produced);
    return true;
  }

  void Close() noexcept override {
    std::shared_ptr<NegotiationState> pending;
    ClosedResources closed;
    {
      std::lock_guard lock(mutex_);
      if (closed_)
        return;
      closed_ = true;
      adapter_ = nullptr;
      adapter_slot_->store(nullptr, std::memory_order_release);
      media_binder_ = nullptr;
      media_binder_handle_.reset();
      pending = std::move(negotiation_);
      negotiation_ = nullptr;
      closed = TakeResourcesLocked();
    }
    closed.Release();
    // Released outside the backend lock: the waiter wakes, observes
    // cancellation and returns false rather than blocking until the timeout.
    if (pending != nullptr)
      pending->Cancel();
  }

  // webrtc::PeerConnectionObserver
  void OnSignalingChange(
      webrtc::PeerConnectionInterface::SignalingState /*state*/) override {}
  void OnDataChannel(
      webrtc::scoped_refptr<webrtc::DataChannelInterface> channel) override {
    if (channel == nullptr)
      return;
    const std::optional<common::DataChannelKind> kind =
        ChannelKindForLabel(channel->label());
    const bool reliable_ordered = kind == common::DataChannelKind::kControl ||
                                  kind == common::DataChannelKind::kKeyboard;
    const bool valid =
        kind.has_value() &&
        (reliable_ordered
             ? channel->ordered() && !channel->maxRetransmitsOpt()
             : !channel->ordered() && channel->maxRetransmitsOpt() == 0);
    if (!valid) {
      channel->Close();
      return;
    }

    common::DataChannelState initial = common::DataChannelState::kFailed;
    {
      std::lock_guard lock(mutex_);
      if (closed_ || peer_ == nullptr ||
          std::any_of(channels_.begin(), channels_.end(),
                      [kind](const ChannelEntry& entry) {
                        return entry.kind == *kind;
                      })) {
        channel->Close();
        return;
      }
      auto observer =
          std::make_unique<ChannelObserver>(adapter_slot_, *kind, channel);
      channel->RegisterObserver(observer.get());
      initial = TranslateChannelState(channel->state());
      channels_.push_back({*kind, channel, std::move(observer)});
    }
    auto* const adapter = adapter_slot_->load(std::memory_order_acquire);
    if (adapter != nullptr) {
      adapter->ReportDataChannelState(adapter->stamp(), *kind, initial);
    }
  }
  void OnRenegotiationNeeded() override {}
  void OnIceGatheringChange(
      webrtc::PeerConnectionInterface::IceGatheringState /*state*/) override {}

  void OnConnectionChange(
      webrtc::PeerConnectionInterface::PeerConnectionState state) override {
    auto* const adapter = adapter_slot_->load(std::memory_order_acquire);
    if (adapter == nullptr)
      return;
    adapter->ReportPeerConnectionState(adapter->stamp(),
                                       TranslatePeerState(state));
  }

  void OnIceConnectionChange(
      webrtc::PeerConnectionInterface::IceConnectionState /*state*/) override {}

  void OnIceCandidate(const webrtc::IceCandidateInterface* candidate) override {
    auto* const adapter = adapter_slot_->load(std::memory_order_acquire);
    if (adapter == nullptr || candidate == nullptr)
      return;
    std::string serialized;
    if (!candidate->ToString(&serialized))
      return;
    common::IceCandidate emitted;
    emitted.media_id = candidate->sdp_mid();
    emitted.candidate = std::move(serialized);
    adapter->ReportLocalIceCandidate(adapter->stamp(), std::move(emitted));
  }

  void OnIceSelectedCandidatePairChanged(
      const webrtc::CandidatePairChangeEvent& event) override {
    auto* const adapter = adapter_slot_->load(std::memory_order_acquire);
    if (adapter == nullptr)
      return;
    const auto& local = event.selected_candidate_pair.local_candidate();
    const bool relayed = local.type() == webrtc::IceCandidateType::kRelay;
    adapter->ReportTransportPath(adapter->stamp(),
                                 relayed ? common::TransportPath::kRelay
                                         : common::TransportPath::kDirect);
  }

 private:
  struct ChannelEntry {
    common::DataChannelKind kind;
    webrtc::scoped_refptr<webrtc::DataChannelInterface> handle;
    std::unique_ptr<ChannelObserver> observer;
  };

  // Everything Close() tears down, detached from the backend under the lock so
  // the blocking upstream calls run without it.
  struct ClosedResources {
    std::vector<ChannelEntry> channels;
    std::shared_ptr<imcodes::rd::AudioLoopbackBuffer> audio_buffer;
    webrtc::scoped_refptr<imcodes::rd::LoopbackAudioDeviceModule> audio_device_module;
    webrtc::scoped_refptr<webrtc::AudioTrackInterface> audio_track;
    webrtc::scoped_refptr<webrtc::AudioSourceInterface> audio_source;
    webrtc::scoped_refptr<webrtc::VideoTrackInterface> video_track;
    webrtc::scoped_refptr<ImcodesVideoTrackSource> video_source;
    webrtc::scoped_refptr<webrtc::PeerConnectionInterface> peer;
    webrtc::scoped_refptr<webrtc::PeerConnectionFactoryInterface> factory;
    std::unique_ptr<webrtc::Thread> signaling_thread;

    void Release() noexcept {
      for (auto& entry : channels) {
        if (entry.handle == nullptr)
          continue;
        entry.handle->UnregisterObserver();
        entry.handle->Close();
        entry.handle = nullptr;
      }
      channels.clear();
      if (audio_buffer != nullptr) {
        audio_buffer->SetEnabled(false);
      }
      if (video_source != nullptr)
        video_source->StopPump();
      video_source = nullptr;
      video_track = nullptr;
      audio_track = nullptr;
      audio_source = nullptr;
      if (peer != nullptr) {
        peer->Close();
        peer = nullptr;
      }
      if (audio_device_module != nullptr) {
        audio_device_module->Terminate();
        audio_device_module = nullptr;
      }
      factory = nullptr;
      if (signaling_thread != nullptr) {
        signaling_thread->Stop();
        signaling_thread.reset();
      }
    }
  };

  [[nodiscard]] const std::shared_ptr<RawVideoPath>& raw_video()
      const noexcept {
    return raw_video_;
  }

  ClosedResources TakeResourcesLocked() noexcept {
    ClosedResources closed;
    // The raw sink holds the track source: drop it before the source goes.
    if (raw_video() != nullptr) raw_video()->SetSink(nullptr);
    raw_video_.reset();
    closed.channels = std::move(channels_);
    channels_.clear();
    closed.audio_buffer = audio_buffer_;
    closed.audio_device_module = std::move(audio_device_module_);
    closed.audio_track = std::move(audio_track_);
    closed.audio_source = std::move(audio_source_);
    closed.video_track = std::move(video_track_);
    closed.video_source = std::move(video_source_);
    closed.peer = std::move(peer_);
    closed.factory = std::move(factory_);
    closed.signaling_thread = std::move(signaling_thread_);
    audio_device_module_ = nullptr;
    audio_track_ = nullptr;
    audio_source_ = nullptr;
    video_track_ = nullptr;
    peer_ = nullptr;
    factory_ = nullptr;
    return closed;
  }

  webrtc::scoped_refptr<webrtc::PeerConnectionInterface> CurrentPeer() {
    std::lock_guard lock(mutex_);
    return peer_;
  }

  void CloseLocked() noexcept {
    closed_ = true;
    adapter_ = nullptr;
    adapter_slot_->store(nullptr, std::memory_order_release);
    media_binder_ = nullptr;
    media_binder_handle_.reset();
    for (auto& entry : channels_) {
      if (entry.handle == nullptr)
        continue;
      entry.handle->UnregisterObserver();
      entry.handle->Close();
      entry.handle = nullptr;
    }
    channels_.clear();
    if (audio_buffer_ != nullptr) {
      audio_buffer_->SetEnabled(false);
    }
    if (raw_video() != nullptr) raw_video()->SetSink(nullptr);
    raw_video_.reset();
    if (video_source_ != nullptr)
      video_source_->StopPump();
    video_source_ = nullptr;
    video_track_ = nullptr;
    audio_track_ = nullptr;
    audio_source_ = nullptr;
    if (peer_ != nullptr) {
      peer_->Close();
      peer_ = nullptr;
    }
    if (audio_device_module_ != nullptr) {
      audio_device_module_->Terminate();
      audio_device_module_ = nullptr;
    }
    factory_ = nullptr;
    if (signaling_thread_ != nullptr) {
      signaling_thread_->Stop();
      signaling_thread_.reset();
    }
  }

  void ClearNegotiation(
      const std::shared_ptr<NegotiationState>& state) noexcept {
    std::lock_guard lock(mutex_);
    if (negotiation_ == state)
      negotiation_ = nullptr;
  }

  bool closed_ = false;
  MacosTransportSessionAdapter* adapter_ = nullptr;
  const AdapterSlot adapter_slot_ =
      std::make_shared<std::atomic<MacosTransportSessionAdapter*>>(nullptr);
  MacosMediaSenderBinder* media_binder_ = nullptr;
  std::shared_ptr<MediaBinderHandle> media_binder_handle_;
  std::shared_ptr<RawVideoPath> raw_video_;
  std::shared_ptr<NegotiationState> negotiation_;
  std::shared_ptr<imcodes::rd::AudioLoopbackBuffer> audio_buffer_ =
      std::make_shared<imcodes::rd::AudioLoopbackBuffer>();
  std::atomic<bool> audio_enabled_{false};
  webrtc::scoped_refptr<imcodes::rd::LoopbackAudioDeviceModule> audio_device_module_;
  webrtc::scoped_refptr<webrtc::AudioTrackInterface> audio_track_;
  webrtc::scoped_refptr<webrtc::AudioSourceInterface> audio_source_;
  webrtc::scoped_refptr<webrtc::VideoTrackInterface> video_track_;
  webrtc::scoped_refptr<ImcodesVideoTrackSource> video_source_;
  std::mutex mutex_;
  std::unique_ptr<webrtc::Thread> signaling_thread_;
  webrtc::scoped_refptr<webrtc::PeerConnectionFactoryInterface> factory_;
  std::shared_ptr<TrafficState> traffic_ = std::make_shared<TrafficState>();
  webrtc::scoped_refptr<webrtc::PeerConnectionInterface> peer_;
  std::vector<ChannelEntry> channels_;
};

}  // namespace

std::unique_ptr<MacosPeerConnectionBackend>
CreatePinnedLibwebrtcTransportBackend() {
  return std::make_unique<PinnedLibwebrtcTransportBackend>();
}

}  // namespace imcodes::remote_desktop::macos
