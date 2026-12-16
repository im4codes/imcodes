#import <CoreGraphics/CoreGraphics.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <Foundation/Foundation.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>

#include "screen_capture_kit_adapter.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <condition_variable>
#include <limits>
#include <mutex>
#include <optional>
#include <unordered_map>
#include <utility>

namespace imcodes::remote_desktop::macos {

void EnsureWindowServerConnection() {
  static std::once_flag once;
  std::call_once(once, [] { (void)CGMainDisplayID(); });
}

namespace {

// The ScreenCaptureKitLimits bounds moved to screen_capture_kit_limits.cc
// together with IsValid(); leaving copies here would be a second source of
// truth for the same limits.

// Hide the host OS cursor from captured video by default (matching Windows
// kEmbedRemoteCursorInVideo and Linux so the viewer renders its own local cursor).
constexpr bool kEmbedRemoteCursorInVideo = false;

std::string DisplayId(common::WorkerGeneration generation,
                      std::uint32_t native_display_id) {
  return "macos-display:" + std::to_string(generation) + ":" +
         std::to_string(native_display_id);
}

// The main display is the origin of the global display space.
bool IsMainDisplay(const ScreenCaptureKitBackendDisplay& display) {
  return display.logical_input_bounds.x == 0.0 &&
         display.logical_input_bounds.y == 0.0;
}

common::DisplayRotation RotationForDisplay(CGDirectDisplayID display_id) {
  EnsureWindowServerConnection();
  int degrees = static_cast<int>(std::lround(CGDisplayRotation(display_id)));
  degrees = ((degrees % 360) + 360) % 360;
  switch (degrees) {
    case 90:
      return common::DisplayRotation::k90;
    case 180:
      return common::DisplayRotation::k180;
    case 270:
      return common::DisplayRotation::k270;
    default:
      return common::DisplayRotation::k0;
  }
}

std::string NSErrorMessage(NSError* error) {
  if (error == nil) {
    return "unknown ScreenCaptureKit error";
  }
  NSString* description = error.localizedDescription;
  return description == nil ? "unknown ScreenCaptureKit error"
                            : std::string(description.UTF8String);
}

dispatch_time_t Deadline(std::uint32_t timeout_ms) {
  return dispatch_time(DISPATCH_TIME_NOW,
                       static_cast<int64_t>(timeout_ms) * NSEC_PER_MSEC);
}

class PixelBufferStorage final : public common::FrameStorage {
 public:
  explicit PixelBufferStorage(CVPixelBufferRef pixel_buffer)
      : pixel_buffer_(pixel_buffer) {
    if (pixel_buffer_ == nullptr) {
      return;
    }
    CVPixelBufferRetain(pixel_buffer_);
    // Read backing size metadata without locking the base address so the
    // zero-copy GPU path avoids CPU mapping unless data() is explicitly called.
    size_ = CVPixelBufferGetDataSize(pixel_buffer_);
    if (size_ == 0) {
      const std::size_t row_bytes = CVPixelBufferGetBytesPerRow(pixel_buffer_);
      const std::size_t height = CVPixelBufferGetHeight(pixel_buffer_);
      if (height == 0 ||
          row_bytes <= std::numeric_limits<std::size_t>::max() / height) {
        size_ = row_bytes * height;
      }
    }
  }

  ~PixelBufferStorage() override {
    if (pixel_buffer_ == nullptr) {
      return;
    }
    if (locked_) {
      CVPixelBufferUnlockBaseAddress(pixel_buffer_,
                                     kCVPixelBufferLock_ReadOnly);
    }
    CVPixelBufferRelease(pixel_buffer_);
  }

  [[nodiscard]] const std::byte* data() const noexcept override {
    std::unique_lock lock(mutex_);
    if (locked_) {
      return data_;
    }
    if (pixel_buffer_ == nullptr || cpu_map_failed_) {
      return nullptr;
    }
    cv_.wait(lock, [this]() { return active_native_pins_ == 0 || locked_; });
    if (locked_) {
      return data_;
    }
    if (CVPixelBufferLockBaseAddress(pixel_buffer_,
                                     kCVPixelBufferLock_ReadOnly) !=
        kCVReturnSuccess) {
      cpu_map_failed_ = true;
      return nullptr;
    }
    data_ = static_cast<const std::byte*>(
        CVPixelBufferGetBaseAddress(pixel_buffer_));
    if (data_ == nullptr) {
      CVPixelBufferUnlockBaseAddress(pixel_buffer_,
                                     kCVPixelBufferLock_ReadOnly);
      cpu_map_failed_ = true;
      return nullptr;
    }
    const std::size_t locked_size = CVPixelBufferGetDataSize(pixel_buffer_);
    if (locked_size > 0) {
      size_ = locked_size;
    }
    locked_ = true;
    return data_;
  }

  [[nodiscard]] std::size_t size() const noexcept override {
    std::lock_guard lock(mutex_);
    return size_;
  }

  [[nodiscard]] bool has_valid_backing() const noexcept override {
    std::lock_guard lock(mutex_);
    return pixel_buffer_ != nullptr && !cpu_map_failed_ &&
           (!locked_ || data_ != nullptr);
  }

  [[nodiscard]] const void* native_handle() const noexcept override {
    std::lock_guard lock(mutex_);
    if (pixel_buffer_ == nullptr || locked_ || cpu_map_failed_) {
      return nullptr;
    }
    return pixel_buffer_;
  }

  [[nodiscard]] std::uint32_t native_handle_tag() const noexcept override {
    std::lock_guard lock(mutex_);
    if (pixel_buffer_ == nullptr || locked_ || cpu_map_failed_) {
      return common::FrameStorage::kNativeHandleTagNone;
    }
    return common::FrameStorage::kNativeHandleTagCoreVideoPixelBuffer;
  }

  [[nodiscard]] const void* AcquireNativeHandle() const noexcept override {
    std::lock_guard lock(mutex_);
    if (pixel_buffer_ == nullptr || locked_ || cpu_map_failed_) {
      return nullptr;
    }
    CVPixelBufferRetain(pixel_buffer_);
    ++active_native_pins_;
    return pixel_buffer_;
  }

  void ReleaseNativeHandle(const void* handle) const noexcept override {
    if (handle == nullptr) {
      return;
    }
    std::lock_guard lock(mutex_);
    CVPixelBufferRelease(
        static_cast<CVPixelBufferRef>(const_cast<void*>(handle)));
    if (active_native_pins_ > 0) {
      --active_native_pins_;
      if (active_native_pins_ == 0) {
        cv_.notify_all();
      }
    }
  }

  [[nodiscard]] std::uint32_t ActiveNativePinsForTest() const noexcept {
    std::lock_guard lock(mutex_);
    return active_native_pins_;
  }

 private:
  CVPixelBufferRef pixel_buffer_ = nullptr;
  mutable std::mutex mutex_;
  mutable std::condition_variable cv_;
  mutable bool locked_ = false;
  mutable bool cpu_map_failed_ = false;
  mutable std::uint32_t active_native_pins_ = 0;
  mutable const std::byte* data_ = nullptr;
  mutable std::size_t size_ = 0;
};

common::ColorPrimaries ColorPrimariesForBuffer(CVPixelBufferRef buffer) {
  CFTypeRef value = CVBufferCopyAttachment(
      buffer, kCVImageBufferColorPrimariesKey, nullptr);
  if (value == nullptr || CFGetTypeID(value) != CFStringGetTypeID()) {
    if (value != nullptr) {
      CFRelease(value);
    }
    return common::ColorPrimaries::kUnspecified;
  }
  common::ColorPrimaries result = common::ColorPrimaries::kUnspecified;
  if (CFEqual(value, kCVImageBufferColorPrimaries_ITU_R_709_2)) {
    result = common::ColorPrimaries::kBt709;
  } else if (CFEqual(value, kCVImageBufferColorPrimaries_P3_D65)) {
    result = common::ColorPrimaries::kDisplayP3;
  }
  CFRelease(value);
  return result;
}

bool IsCompleteScreenFrame(CMSampleBufferRef sample_buffer) {
  CFArrayRef attachments =
      CMSampleBufferGetSampleAttachmentsArray(sample_buffer, false);
  if (attachments == nullptr || CFArrayGetCount(attachments) == 0) {
    return false;
  }
  CFDictionaryRef dictionary = static_cast<CFDictionaryRef>(
      CFArrayGetValueAtIndex(attachments, 0));
  CFTypeRef status = CFDictionaryGetValue(
      dictionary, (__bridge const void*)SCStreamFrameInfoStatus);
  return status != nullptr &&
         [(__bridge NSNumber*)status integerValue] == SCFrameStatusComplete;
}

std::optional<common::CapturedFrame> ConvertFrame(
    CMSampleBufferRef sample_buffer) {
  if (sample_buffer == nullptr || !CMSampleBufferIsValid(sample_buffer) ||
      !IsCompleteScreenFrame(sample_buffer)) {
    return std::nullopt;
  }
  CVPixelBufferRef pixel_buffer =
      CMSampleBufferGetImageBuffer(sample_buffer);
  if (pixel_buffer == nullptr) {
    return std::nullopt;
  }

  CMTime timestamp = CMSampleBufferGetPresentationTimeStamp(sample_buffer);
  const double seconds = CMTimeGetSeconds(timestamp);
  if (!std::isfinite(seconds) || seconds < 0.0 ||
      seconds > static_cast<double>(std::numeric_limits<std::int64_t>::max()) /
                    1'000'000.0) {
    return std::nullopt;
  }

  auto storage = std::make_shared<PixelBufferStorage>(pixel_buffer);
  common::CapturedFrame frame{
      .encoded_pixels =
          {static_cast<std::uint32_t>(CVPixelBufferGetWidth(pixel_buffer)),
           static_cast<std::uint32_t>(CVPixelBufferGetHeight(pixel_buffer))},
      .pixel_format = common::PixelFormat::kBgra8888,
      .row_bytes =
          static_cast<std::uint32_t>(CVPixelBufferGetBytesPerRow(pixel_buffer)),
      .capture_time_us =
          static_cast<std::int64_t>(std::llround(seconds * 1'000'000.0)),
      .color_primaries = ColorPrimariesForBuffer(pixel_buffer),
      .storage = std::move(storage),
  };
  if (!frame.IsValid()) {
    return std::nullopt;
  }
  return frame;
}

}  // namespace
}  // namespace imcodes::remote_desktop::macos

@interface IMCodesScreenCaptureOutput
    : NSObject <SCStreamOutput, SCStreamDelegate> {
@private
  void (^_frameHandler)(CMSampleBufferRef);
  void (^_audioHandler)(CMSampleBufferRef);
  void (^_errorHandler)(NSError*);
}
@property(atomic, copy) void (^frameHandler)(CMSampleBufferRef);
@property(atomic, copy) void (^audioHandler)(CMSampleBufferRef);
@property(atomic, copy) void (^errorHandler)(NSError*);
@end

@implementation IMCodesScreenCaptureOutput
@synthesize frameHandler = _frameHandler;
@synthesize audioHandler = _audioHandler;
@synthesize errorHandler = _errorHandler;

- (void)stream:(SCStream*)stream
    didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
                   ofType:(SCStreamOutputType)type {
  (void)stream;
  if (type == SCStreamOutputTypeScreen) {
    void (^handler)(CMSampleBufferRef) = self.frameHandler;
    if (handler != nil) {
      handler(sampleBuffer);
    }
    return;
  }
#if defined(__MAC_13_0)
  if (@available(macOS 13.0, *)) {
    if (type == SCStreamOutputTypeAudio) {
      void (^handler)(CMSampleBufferRef) = self.audioHandler;
      if (handler != nil) {
        handler(sampleBuffer);
      }
    }
  }
#endif
}

- (void)stream:(SCStream*)stream didStopWithError:(NSError*)error {
  (void)stream;
  void (^handler)(NSError*) = self.errorHandler;
  if (handler != nil) {
    handler(error);
  }
}
@end

namespace imcodes::remote_desktop::macos {

namespace {

bool PushCoreAudioPcmToLoopbackBufferImpl(
    imcodes::rd::AudioLoopbackBuffer& buffer,
    const std::atomic<bool>* audio_gate,
    std::uint32_t sample_rate,
    std::uint32_t channels_per_frame,
    std::uint32_t bits_per_channel,
    std::uint32_t format_flags,
    std::size_t frame_count,
    std::size_t buffer_count,
    const void* const* buffer_ptrs,
    const std::size_t* buffer_sizes) {
  if (audio_gate != nullptr && !audio_gate->load(std::memory_order_acquire)) {
    return false;
  }
  if (!buffer.enabled() || sample_rate == 0 || channels_per_frame == 0 ||
      frame_count == 0 || buffer_count == 0 || buffer_ptrs == nullptr ||
      buffer_sizes == nullptr) {
    return false;
  }
  constexpr std::uint32_t kFlagFloat = 1U << 0;
  constexpr std::uint32_t kFlagBigEndian = 1U << 1;
  constexpr std::uint32_t kFlagNonInterleaved = 1U << 5;
  if ((format_flags & kFlagBigEndian) != 0) {
    return false;
  }
  const bool is_float = (format_flags & kFlagFloat) != 0;
  const bool is_non_interleaved =
      (format_flags & kFlagNonInterleaved) != 0 ||
      (buffer_count > 1 && channels_per_frame > 1);
  const int rate = static_cast<int>(sample_rate);
  const int channels = static_cast<int>(channels_per_frame);

  if (is_non_interleaved) {
    if (buffer_count < channels_per_frame) {
      return false;
    }
    if (is_float && bits_per_channel == 32) {
      if (frame_count > std::numeric_limits<std::size_t>::max() / sizeof(float)) {
        return false;
      }
      const std::size_t needed = frame_count * sizeof(float);
      if (buffer_ptrs[0] == nullptr || buffer_sizes[0] < needed) return false;
      const float* left = static_cast<const float*>(buffer_ptrs[0]);
      const float* right = nullptr;
      if (channels_per_frame >= 2 && buffer_ptrs[1] != nullptr &&
          buffer_sizes[1] >= needed) {
        right = static_cast<const float*>(buffer_ptrs[1]);
      }
      return buffer.PushFloat32PlanarGuarded(left, right, frame_count, rate,
                                             audio_gate);
    }
    if (!is_float && bits_per_channel == 16) {
      if (frame_count >
          std::numeric_limits<std::size_t>::max() / sizeof(std::int16_t)) {
        return false;
      }
      const std::size_t needed = frame_count * sizeof(std::int16_t);
      if (buffer_ptrs[0] == nullptr || buffer_sizes[0] < needed) return false;
      const auto* left = static_cast<const std::int16_t*>(buffer_ptrs[0]);
      const std::int16_t* right =
          (channels_per_frame >= 2 && buffer_ptrs[1] != nullptr &&
           buffer_sizes[1] >= needed)
              ? static_cast<const std::int16_t*>(buffer_ptrs[1])
              : left;
      constexpr std::size_t kChunkFrames = 960;
      std::int16_t scratch[kChunkFrames * 2];
      std::size_t offset = 0;
      bool any_pushed = false;
      while (offset < frame_count) {
        const std::size_t n = std::min(kChunkFrames, frame_count - offset);
        for (std::size_t i = 0; i < n; ++i) {
          scratch[i * 2] = left[offset + i];
          scratch[i * 2 + 1] = right[offset + i];
        }
        if (!buffer.PushInt16InterleavedGuarded(scratch, n, rate, 2,
                                                audio_gate)) {
          return false;
        }
        any_pushed = true;
        offset += n;
      }
      return any_pushed;
    }
    return false;
  }

  if (buffer_ptrs[0] == nullptr) return false;
  if (is_float && bits_per_channel == 32) {
    const std::size_t sample_bytes = channels_per_frame * sizeof(float);
    if (sample_bytes == 0 ||
        frame_count > std::numeric_limits<std::size_t>::max() / sample_bytes) {
      return false;
    }
    if (buffer_sizes[0] < frame_count * sample_bytes) return false;
    return buffer.PushFloat32InterleavedGuarded(
        static_cast<const float*>(buffer_ptrs[0]), frame_count, rate, channels,
        audio_gate);
  }
  if (!is_float && bits_per_channel == 16) {
    const std::size_t sample_bytes = channels_per_frame * sizeof(std::int16_t);
    if (sample_bytes == 0 ||
        frame_count > std::numeric_limits<std::size_t>::max() / sample_bytes) {
      return false;
    }
    if (buffer_sizes[0] < frame_count * sample_bytes) return false;
    return buffer.PushInt16InterleavedGuarded(
        static_cast<const std::int16_t*>(buffer_ptrs[0]), frame_count, rate,
        channels, audio_gate);
  }
  return false;
}

}  // namespace

bool PushCoreAudioPcmToLoopbackBufferIfAllowed(
    imcodes::rd::AudioLoopbackBuffer& buffer,
    const std::atomic<bool>* audio_gate,
    std::uint32_t sample_rate,
    std::uint32_t channels_per_frame,
    std::uint32_t bits_per_channel,
    std::uint32_t format_flags,
    std::size_t frame_count,
    std::size_t buffer_count,
    const void* const* buffer_ptrs,
    const std::size_t* buffer_sizes) {
  return PushCoreAudioPcmToLoopbackBufferImpl(
      buffer, audio_gate, sample_rate, channels_per_frame, bits_per_channel,
      format_flags, frame_count, buffer_count, buffer_ptrs, buffer_sizes);
}

void PushCoreAudioPcmToLoopbackBuffer(imcodes::rd::AudioLoopbackBuffer& buffer,
                                      std::uint32_t sample_rate,
                                      std::uint32_t channels_per_frame,
                                      std::uint32_t bits_per_channel,
                                      std::uint32_t format_flags,
                                      std::size_t frame_count,
                                      std::size_t buffer_count,
                                      const void* const* buffer_ptrs,
                                      const std::size_t* buffer_sizes) {
  (void)PushCoreAudioPcmToLoopbackBufferImpl(
      buffer, nullptr, sample_rate, channels_per_frame, bits_per_channel,
      format_flags, frame_count, buffer_count, buffer_ptrs, buffer_sizes);
}

namespace {

SCStreamConfiguration* BuildSCStreamConfiguration(
    const ScreenCaptureKitStreamConfiguration& configuration,
    bool capture_audio) {
  SCStreamConfiguration* stream_configuration =
      [[SCStreamConfiguration alloc] init];
  stream_configuration.width = configuration.encoded_pixels.width;
  stream_configuration.height = configuration.encoded_pixels.height;
  stream_configuration.pixelFormat = kCVPixelFormatType_32BGRA;
  stream_configuration.minimumFrameInterval =
      CMTimeMake(1, configuration.frame_rate);
  // Give SCStream's IOSurface pool headroom above max_pending_frames so async
  // zero-copy retention inside VideoToolbox never starves capture delivery.
  stream_configuration.queueDepth = std::min<NSInteger>(
      8, std::max<NSInteger>(
             static_cast<NSInteger>(configuration.max_pending_frames) + 2, 4));
  stream_configuration.showsCursor = configuration.show_cursor;
#if defined(__MAC_13_0)
  if (@available(macOS 13.0, *)) {
    stream_configuration.capturesAudio = capture_audio ? YES : NO;
    stream_configuration.sampleRate = imcodes::rd::kAudioSampleRateHz;
    stream_configuration.channelCount =
        static_cast<NSInteger>(imcodes::rd::kAudioChannels);
    stream_configuration.excludesCurrentProcessAudio = YES;
  } else {
    (void)capture_audio;
  }
#else
  (void)capture_audio;
#endif
  return stream_configuration;
}

void HandleAudioSampleBuffer(CMSampleBufferRef sample_buffer,
                             imcodes::rd::AudioLoopbackBuffer& buffer,
                             const std::atomic<bool>* audio_gate) {
  if (sample_buffer == nullptr || !buffer.enabled() ||
      (audio_gate != nullptr && !audio_gate->load(std::memory_order_acquire))) {
    return;
  }
  CMFormatDescriptionRef format =
      CMSampleBufferGetFormatDescription(sample_buffer);
  if (format == nullptr) return;
  const AudioStreamBasicDescription* asbd =
      CMAudioFormatDescriptionGetStreamBasicDescription(format);
  if (asbd == nullptr || asbd->mFormatID != kAudioFormatLinearPCM) return;
  const CMItemCount num_samples = CMSampleBufferGetNumSamples(sample_buffer);
  if (num_samples <= 0) return;

  std::size_t list_size_needed = 0;
  if (CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
          sample_buffer, &list_size_needed, nullptr, 0, nullptr, nullptr, 0,
          nullptr) != noErr ||
      list_size_needed < sizeof(AudioBufferList)) {
    return;
  }
  alignas(16) std::byte inline_storage[512];
  std::vector<std::byte> heap_storage;
  AudioBufferList* abl = nullptr;
  if (list_size_needed <= sizeof(inline_storage)) {
    abl = reinterpret_cast<AudioBufferList*>(inline_storage);
  } else {
    heap_storage.resize(list_size_needed);
    abl = reinterpret_cast<AudioBufferList*>(heap_storage.data());
  }
  CMBlockBufferRef block_buffer = nullptr;
  const OSStatus status =
      CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
          sample_buffer, nullptr, abl, list_size_needed, nullptr, nullptr,
          kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
          &block_buffer);
  if (status == noErr && abl->mNumberBuffers > 0) {
    constexpr std::uint32_t kMaxBuffers = 16;
    const std::uint32_t count =
        std::min<std::uint32_t>(abl->mNumberBuffers, kMaxBuffers);
    const void* ptrs[kMaxBuffers]{};
    std::size_t sizes[kMaxBuffers]{};
    for (std::uint32_t i = 0; i < count; ++i) {
      ptrs[i] = abl->mBuffers[i].mData;
      sizes[i] = abl->mBuffers[i].mDataByteSize;
    }
    (void)PushCoreAudioPcmToLoopbackBufferIfAllowed(
        buffer, audio_gate,
        static_cast<std::uint32_t>(std::lround(asbd->mSampleRate)),
        asbd->mChannelsPerFrame, asbd->mBitsPerChannel, asbd->mFormatFlags,
        static_cast<std::size_t>(num_samples), count, ptrs, sizes);
  }
  if (block_buffer != nullptr) {
    CFRelease(block_buffer);
  }
}

struct AppleScreenCaptureKitStreamState {
  std::atomic<bool> stopped{false};
  std::atomic<bool> first_frame_seen{false};
  std::atomic<bool> terminal_error_seen{false};
  dispatch_semaphore_t first_frame_semaphore = dispatch_semaphore_create(0);
  std::mutex sink_mutex;
  ScreenCaptureKitBackendFrameSink frame_sink;
  ScreenCaptureKitBackendErrorSink error_sink;

  AppleScreenCaptureKitStreamState(
      ScreenCaptureKitBackendFrameSink frame_sink_in,
      ScreenCaptureKitBackendErrorSink error_sink_in)
      : frame_sink(std::move(frame_sink_in)),
        error_sink(std::move(error_sink_in)) {}

  void MarkStoppedAndClearSinks() noexcept {
    stopped.store(true, std::memory_order_release);
    {
      std::lock_guard lock(sink_mutex);
      frame_sink = {};
      error_sink = {};
    }
    dispatch_semaphore_signal(first_frame_semaphore);
  }
};

class AppleScreenCaptureKitStream final : public ScreenCaptureKitBackendStream {
 public:
  AppleScreenCaptureKitStream(
      SCStream* stream,
      IMCodesScreenCaptureOutput* output,
      dispatch_queue_t queue,
      dispatch_queue_t audio_queue,
      ScreenCaptureKitStreamConfiguration configuration,
      ScreenCaptureKitBackendFrameSink frame_sink,
      ScreenCaptureKitBackendErrorSink error_sink)
      : stream_(stream),
        output_(output),
        queue_(queue),
        audio_queue_(audio_queue),
        configuration_(std::move(configuration)),
        state_(std::make_shared<AppleScreenCaptureKitStreamState>(
            std::move(frame_sink),
            std::move(error_sink))) {
    std::shared_ptr<AppleScreenCaptureKitStreamState> state = state_;
    output_.frameHandler = ^(CMSampleBufferRef sample_buffer) {
      if (state->stopped.load(std::memory_order_acquire)) {
        return;
      }
      std::optional<common::CapturedFrame> frame = ConvertFrame(sample_buffer);
      if (!frame.has_value()) {
        return;
      }
      if (state->stopped.load(std::memory_order_acquire)) {
        return;
      }
      if (!state->first_frame_seen.exchange(true, std::memory_order_acq_rel)) {
        dispatch_semaphore_signal(state->first_frame_semaphore);
      }
      ScreenCaptureKitBackendFrameSink sink;
      {
        std::lock_guard lock(state->sink_mutex);
        if (state->stopped.load(std::memory_order_acquire) ||
            !state->frame_sink) {
          return;
        }
        sink = state->frame_sink;
      }
      sink(std::move(*frame));
    };
    if (configuration_.audio_buffer != nullptr) {
      std::shared_ptr<imcodes::rd::AudioLoopbackBuffer> audio_buffer =
          configuration_.audio_buffer;
      std::shared_ptr<std::atomic<bool>> audio_gate = configuration_.audio_gate;
      output_.audioHandler = ^(CMSampleBufferRef sample_buffer) {
        if (state->stopped.load(std::memory_order_acquire)) {
          return;
        }
        if (audio_gate != nullptr &&
            !audio_gate->load(std::memory_order_acquire)) {
          return;
        }
        HandleAudioSampleBuffer(sample_buffer, *audio_buffer, audio_gate.get());
      };
    }
    output_.errorHandler = ^(NSError* error) {
      if (state->stopped.load(std::memory_order_acquire)) {
        return;
      }
      state->terminal_error_seen.store(true, std::memory_order_release);
      if (!state->first_frame_seen.load(std::memory_order_acquire)) {
        dispatch_semaphore_signal(state->first_frame_semaphore);
      }
      ScreenCaptureKitBackendErrorSink sink;
      {
        std::lock_guard lock(state->sink_mutex);
        if (state->stopped.load(std::memory_order_acquire) ||
            !state->error_sink) {
          return;
        }
        sink = state->error_sink;
      }
      sink(CaptureError{CGPreflightScreenCaptureAccess()
                            ? CaptureErrorCode::kStreamStopped
                            : CaptureErrorCode::kPermissionDenied,
                        NSErrorMessage(error)});
    };
  }

  ~AppleScreenCaptureKitStream() override { Stop(250); }

  bool Start(std::uint32_t timeout_ms, std::string* error) override {
    NSError* output_error = nil;
    if (![stream_ addStreamOutput:output_
                            type:SCStreamOutputTypeScreen
              sampleHandlerQueue:queue_
                           error:&output_error]) {
      if (error != nullptr) {
        *error = NSErrorMessage(output_error);
      }
      return false;
    }
#if defined(__MAC_13_0)
    if (@available(macOS 13.0, *)) {
      if (audio_queue_ != nullptr) {
        NSError* audio_output_error = nil;
        const BOOL attached = [stream_ addStreamOutput:output_
                                                  type:SCStreamOutputTypeAudio
                                    sampleHandlerQueue:audio_queue_
                                                 error:&audio_output_error];
        audio_supported_.store(attached == YES, std::memory_order_release);
      }
    }
#endif

    dispatch_semaphore_t semaphore = dispatch_semaphore_create(0);
    __block NSError* start_error = nil;
    start_requested_ = true;
    [stream_ startCaptureWithCompletionHandler:^(NSError* completion_error) {
      start_error = completion_error;
      dispatch_semaphore_signal(semaphore);
    }];
    if (dispatch_semaphore_wait(semaphore, Deadline(timeout_ms)) != 0) {
      if (error != nullptr) {
        *error = "ScreenCaptureKit stream start timed out";
      }
      return false;
    }
    if (start_error != nil) {
      if (error != nullptr) {
        *error = NSErrorMessage(start_error);
      }
      return false;
    }
    return true;
  }

  bool WaitForFirstFrame(std::uint32_t timeout_ms,
                         std::string* error) override {
    if (state_->terminal_error_seen.load(std::memory_order_acquire)) {
      if (error != nullptr) {
        *error = "ScreenCaptureKit stopped before handoff";
      }
      return false;
    }
    if (!state_->first_frame_seen.load(std::memory_order_acquire)) {
      if (dispatch_semaphore_wait(state_->first_frame_semaphore,
                                  Deadline(timeout_ms)) != 0) {
        if (error != nullptr) {
          *error = "ScreenCaptureKit first frame timed out";
        }
        return false;
      }
    }
    if (state_->terminal_error_seen.load(std::memory_order_acquire) ||
        !state_->first_frame_seen.load(std::memory_order_acquire)) {
      if (error != nullptr) {
        *error = state_->terminal_error_seen.load(std::memory_order_acquire)
                     ? "ScreenCaptureKit stopped before handoff"
                     : "ScreenCaptureKit first frame was unavailable";
      }
      return false;
    }
    return true;
  }

  [[nodiscard]] bool SupportsAudio() const noexcept override {
#if defined(__MAC_13_0)
    if (@available(macOS 13.0, *)) {
      return audio_supported_.load(std::memory_order_acquire);
    }
#endif
    return false;
  }

  void SetAudioEnabledAsync(
      bool enabled,
      std::function<void(bool)> completion) noexcept override {
#if defined(__MAC_13_0)
    if (@available(macOS 13.0, *)) {
      if (!audio_supported_.load(std::memory_order_acquire) || stream_ == nil) {
        if (completion) completion(false);
        return;
      }
      if (!enabled && configuration_.audio_gate != nullptr) {
        configuration_.audio_gate->store(false, std::memory_order_release);
      }
      SCStreamConfiguration* updated =
          BuildSCStreamConfiguration(configuration_, enabled);
      auto cb = std::make_shared<std::function<void(bool)>>(std::move(completion));
      [stream_ updateConfiguration:updated
                 completionHandler:^(NSError* error) {
                   if (cb && *cb) {
                     (*cb)(error == nil);
                   }
                 }];
      return;
    }
#endif
    (void)enabled;
    if (completion) completion(false);
  }

  void Stop(std::uint32_t timeout_ms) noexcept override {
    if (configuration_.audio_gate != nullptr) {
      configuration_.audio_gate->store(false, std::memory_order_release);
    }
    // Disarm callbacks and clear Objective-C handlers BEFORE asking SCStream
    // to stop so `stream:didStopWithError:` emitted during teardown cannot fire
    // `error_sink` or retain stale state.
    state_->MarkStoppedAndClearSinks();
    output_.frameHandler = nil;
    output_.audioHandler = nil;
    output_.errorHandler = nil;
    if (!start_requested_) {
      return;
    }
    start_requested_ = false;
    dispatch_semaphore_t semaphore = dispatch_semaphore_create(0);
    [stream_ stopCaptureWithCompletionHandler:^(NSError* error) {
      (void)error;
      dispatch_semaphore_signal(semaphore);
    }];
    (void)dispatch_semaphore_wait(semaphore, Deadline(timeout_ms));
  }

 private:
  __strong SCStream* stream_ = nil;
  __strong IMCodesScreenCaptureOutput* output_ = nil;
  dispatch_queue_t queue_ = nullptr;
  dispatch_queue_t audio_queue_ = nullptr;
  ScreenCaptureKitStreamConfiguration configuration_;
  std::shared_ptr<AppleScreenCaptureKitStreamState> state_;
  std::atomic<bool> audio_supported_{false};
  bool start_requested_ = false;
};

class AppleScreenCaptureKitBackend final : public ScreenCaptureKitBackend {
 public:
  [[nodiscard]] bool SupportsAudio() const noexcept override {
#if defined(__MAC_13_0)
    if (@available(macOS 13.0, *)) {
      return true;
    }
#endif
    return false;
  }

  [[nodiscard]] common::ReadinessState ProbeReadiness() noexcept override {
    // CGPreflightScreenCaptureAccess is intentionally non-interactive. Never
    // call CGRequestScreenCaptureAccess from a remote route.
    if ([SCShareableContent class] == Nil) {
      return common::ReadinessState::kUnavailable;
    }
    return CGPreflightScreenCaptureAccess()
               ? common::ReadinessState::kReady
               : common::ReadinessState::kUnavailable;
  }

  bool EnumerateDisplays(
      std::uint32_t timeout_ms,
      std::uint32_t max_displays,
      std::vector<ScreenCaptureKitBackendDisplay>* displays,
      CaptureError* error) override {
    if (displays == nullptr || error == nullptr) {
      return false;
    }
    if (ProbeReadiness() != common::ReadinessState::kReady) {
      *error = {CaptureErrorCode::kPermissionDenied,
                "Screen Recording permission is not currently granted"};
      return false;
    }

    struct Result {
      std::mutex mutex;
      SCShareableContent* content = nil;
      NSError* error = nil;
    };
    auto result = std::make_shared<Result>();
    dispatch_semaphore_t semaphore = dispatch_semaphore_create(0);
    [SCShareableContent
        getShareableContentExcludingDesktopWindows:YES
                                onScreenWindowsOnly:YES
                                 completionHandler:^(SCShareableContent* content,
                                                     NSError* content_error) {
                                   {
                                     std::lock_guard lock(result->mutex);
                                     result->content = content;
                                     result->error = content_error;
                                   }
                                   dispatch_semaphore_signal(semaphore);
                                 }];
    if (dispatch_semaphore_wait(semaphore, Deadline(timeout_ms)) != 0) {
      *error = {CaptureErrorCode::kEnumerationTimedOut,
                "ScreenCaptureKit display enumeration timed out"};
      return false;
    }

    SCShareableContent* content = nil;
    NSError* content_error = nil;
    {
      std::lock_guard lock(result->mutex);
      content = result->content;
      content_error = result->error;
    }
    if (content_error != nil || content == nil) {
      *error = {CGPreflightScreenCaptureAccess()
                    ? CaptureErrorCode::kEnumerationFailed
                    : CaptureErrorCode::kPermissionDenied,
                NSErrorMessage(content_error)};
      return false;
    }

    std::vector<ScreenCaptureKitBackendDisplay> found;
    found.reserve(std::min<std::size_t>(content.displays.count, max_displays));
    for (SCDisplay* display in content.displays) {
      if (found.size() >= max_displays) {
        break;
      }
      const CGRect frame = display.frame;
      const auto pixel_width = static_cast<std::uint32_t>(display.width);
      const auto pixel_height = static_cast<std::uint32_t>(display.height);
      if (display.displayID == 0 || pixel_width == 0 || pixel_height == 0 ||
          !std::isfinite(frame.origin.x) || !std::isfinite(frame.origin.y) ||
          !std::isfinite(frame.size.width) ||
          !std::isfinite(frame.size.height) || frame.size.width <= 0.0 ||
          frame.size.height <= 0.0) {
        continue;
      }
      const double scale_x = pixel_width / frame.size.width;
      const double scale_y = pixel_height / frame.size.height;
      const double scale = std::max(scale_x, scale_y);
      ScreenCaptureKitBackendDisplay candidate{
          .native_display_id = display.displayID,
          .encoded_pixels = {pixel_width, pixel_height},
          .logical_input_bounds = {frame.origin.x, frame.origin.y,
                                   frame.size.width, frame.size.height},
          .scale = scale,
          .rotation = RotationForDisplay(display.displayID),
          .cursor_supported = true,
      };
      if (candidate.encoded_pixels.IsValid() &&
          candidate.logical_input_bounds.IsValid() &&
          std::isfinite(candidate.scale) && candidate.scale > 0.0 &&
          candidate.scale <= 16.0) {
        found.push_back(candidate);
      }
    }
    std::sort(found.begin(), found.end(), [](const auto& left, const auto& right) {
      return left.native_display_id < right.native_display_id;
    });
    if (found.empty()) {
      *error = {CaptureErrorCode::kNoPresentableDisplay,
                "ScreenCaptureKit reported no presentable display"};
      return false;
    }
    *displays = std::move(found);
    *error = {};
    return true;
  }

  std::unique_ptr<ScreenCaptureKitBackendStream> CreateStream(
      const ScreenCaptureKitStreamConfiguration& configuration,
      ScreenCaptureKitBackendFrameSink frame_sink,
      ScreenCaptureKitBackendErrorSink error_sink,
      CaptureError* error) override {
    if (error == nullptr) {
      return nullptr;
    }
    if (ProbeReadiness() != common::ReadinessState::kReady) {
      *error = {CaptureErrorCode::kPermissionDenied,
                "Screen Recording permission is not currently granted"};
      return nullptr;
    }

    // Stream creation re-enumerates so a stale SCDisplay Objective-C object is
    // never retained across a topology refresh.
    struct Result {
      std::mutex mutex;
      SCShareableContent* content = nil;
      NSError* error = nil;
    };
    auto result = std::make_shared<Result>();
    dispatch_semaphore_t semaphore = dispatch_semaphore_create(0);
    [SCShareableContent
        getShareableContentExcludingDesktopWindows:YES
                                onScreenWindowsOnly:YES
                                 completionHandler:^(SCShareableContent* content,
                                                     NSError* content_error) {
                                   {
                                     std::lock_guard lock(result->mutex);
                                     result->content = content;
                                     result->error = content_error;
                                   }
                                   dispatch_semaphore_signal(semaphore);
                                 }];
    if (dispatch_semaphore_wait(
            semaphore, Deadline(configuration.display_lookup_timeout_ms)) != 0) {
      *error = {CaptureErrorCode::kEnumerationTimedOut,
                "ScreenCaptureKit stream display lookup timed out"};
      return nullptr;
    }
    SCShareableContent* content = nil;
    NSError* content_error = nil;
    {
      std::lock_guard lock(result->mutex);
      content = result->content;
      content_error = result->error;
    }
    if (content_error != nil || content == nil) {
      *error = {CGPreflightScreenCaptureAccess()
                    ? CaptureErrorCode::kEnumerationFailed
                    : CaptureErrorCode::kPermissionDenied,
                NSErrorMessage(content_error)};
      return nullptr;
    }
    SCDisplay* selected = nil;
    for (SCDisplay* display in content.displays) {
      if (display.displayID == configuration.native_display_id) {
        selected = display;
        break;
      }
    }
    if (selected == nil) {
      *error = {CaptureErrorCode::kInvalidDisplay,
                "selected display is no longer present"};
      return nullptr;
    }

    SCContentFilter* filter =
        [[SCContentFilter alloc] initWithDisplay:selected excludingWindows:@[]];
    SCStreamConfiguration* stream_configuration =
        BuildSCStreamConfiguration(configuration, configuration.capture_audio);

    IMCodesScreenCaptureOutput* output =
        [[IMCodesScreenCaptureOutput alloc] init];
    // Every captured frame is encoded synchronously on whatever thread
    // SCStream calls this queue's block on (Encode() runs inline inside
    // Deliver(), not dispatched elsewhere) -- so this queue's QoS is the
    // scheduling priority of the entire capture-to-encode path, every frame,
    // for the life of the session. An unqualified DISPATCH_QUEUE_SERIAL gets
    // QOS_CLASS_UNSPECIFIED, which the system is free to schedule behind
    // ordinary or even background work under any real contention (another
    // app compiling, Spotlight indexing, thermal pressure); this is a
    // real-time interactive stream the operator is watching live, so it gets
    // the same top QoS class AVFoundation/ScreenCaptureKit's own sample code
    // uses for capture output queues.
    dispatch_queue_attr_t queue_attributes = dispatch_queue_attr_make_with_qos_class(
        DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0);
    dispatch_queue_t queue = dispatch_queue_create(
        "codes.im.remote-desktop.capture", queue_attributes);
    dispatch_queue_t audio_queue = nullptr;
    if (configuration.audio_buffer != nullptr) {
      audio_queue = dispatch_queue_create(
          "codes.im.remote-desktop.capture.audio", queue_attributes);
    }
    SCStream* stream = [[SCStream alloc] initWithFilter:filter
                                          configuration:stream_configuration
                                               delegate:output];
    if (stream == nil) {
      *error = {CaptureErrorCode::kStreamStartFailed,
                "ScreenCaptureKit did not create a stream"};
      return nullptr;
    }
    *error = {};
    return std::make_unique<AppleScreenCaptureKitStream>(
        stream, output, queue, audio_queue, configuration,
        std::move(frame_sink), std::move(error_sink));
  }
};

struct DeliveryState {
  mutable std::mutex mutex;
  bool accepting = false;
  std::uint64_t active_generation = 0;
  std::uint64_t active_stream_token = 0;
  std::uint64_t candidate_generation = 0;
  std::uint64_t candidate_stream_token = 0;
  bool candidate_terminal_failed = false;
  CaptureError candidate_terminal_error;
  std::uint32_t max_pending_frames = 0;
  common::CapturedFrameSink sink;
  CaptureError last_error;
  ScreenCaptureKitStatistics statistics;
  std::function<void()> pre_sink_callback_hook;

  void BeginStart(std::uint64_t generation,
                  std::uint64_t stream_token,
                  common::CapturedFrameSink next_sink) {
    std::lock_guard lock(mutex);
    accepting = true;
    active_generation = generation;
    active_stream_token = stream_token;
    candidate_generation = 0;
    candidate_stream_token = 0;
    candidate_terminal_failed = false;
    candidate_terminal_error = {};
    sink = std::move(next_sink);
    last_error = {};
  }

  void FailStartup(std::uint64_t generation,
                   std::uint64_t stream_token,
                   CaptureError error) {
    std::lock_guard lock(mutex);
    if (active_generation == generation &&
        active_stream_token == stream_token) {
      active_stream_token = 0;
    }
    if (!accepting) {
      return;
    }
    accepting = false;
    sink = {};
    last_error = std::move(error);
  }

  void BeginCandidate(std::uint64_t generation, std::uint64_t stream_token) {
    std::lock_guard lock(mutex);
    candidate_generation = generation;
    candidate_stream_token = stream_token;
    candidate_terminal_failed = false;
    candidate_terminal_error = {};
  }

  void ClearCandidate(std::uint64_t generation, std::uint64_t stream_token) {
    std::lock_guard lock(mutex);
    if (candidate_generation == generation &&
        candidate_stream_token == stream_token) {
      candidate_generation = 0;
      candidate_stream_token = 0;
      candidate_terminal_failed = false;
      candidate_terminal_error = {};
    }
  }

  bool TryCommitRetargetCandidate(std::uint64_t generation,
                                  std::uint64_t fresh_token) {
    std::lock_guard lock(mutex);
    const bool matches_candidate =
        candidate_generation == generation &&
        candidate_stream_token == fresh_token;
    const bool ok =
        accepting && matches_candidate && !candidate_terminal_failed;
    if (matches_candidate) {
      candidate_generation = 0;
      candidate_stream_token = 0;
      candidate_terminal_failed = false;
      candidate_terminal_error = {};
    }
    if (!ok) {
      return false;
    }
    active_generation = generation;
    active_stream_token = fresh_token;
    return true;
  }

  void StopAccepting() noexcept {
    std::lock_guard lock(mutex);
    accepting = false;
    active_generation = 0;
    active_stream_token = 0;
    candidate_generation = 0;
    candidate_stream_token = 0;
    candidate_terminal_failed = false;
    candidate_terminal_error = {};
    sink = {};
  }

  std::function<void()> CopyPreSinkCallbackHook() const {
    std::lock_guard lock(mutex);
    return pre_sink_callback_hook;
  }

  void Deliver(std::uint64_t generation,
               std::uint64_t stream_token,
               common::CapturedFrame frame) {
    common::CapturedFrameSink current_sink;
    {
      std::lock_guard lock(mutex);
      if (active_generation != generation ||
          active_stream_token != stream_token ||
          !accepting) {
        ++statistics.ignored_late_frames;
        return;
      }
      if (!frame.IsValid()) {
        ++statistics.rejected_invalid_frames;
        return;
      }
      if (statistics.pending_frames >= max_pending_frames) {
        ++statistics.dropped_backpressure_frames;
        return;
      }
      ++statistics.pending_frames;
      ++statistics.accepted_frames;
      current_sink = sink;
    }
    current_sink(std::move(frame));
    {
      std::lock_guard lock(mutex);
      if (statistics.pending_frames > 0) {
        --statistics.pending_frames;
      }
    }
  }

  void HandleStreamError(std::uint64_t generation,
                         std::uint64_t stream_token,
                         CaptureError error) {
    std::lock_guard lock(mutex);
    if (candidate_generation == generation &&
        candidate_stream_token == stream_token) {
      candidate_terminal_failed = true;
      candidate_terminal_error = std::move(error);
      return;
    }
    if (active_generation != generation ||
        active_stream_token != stream_token ||
        !accepting) {
      return;
    }
    accepting = false;
    sink = {};
    last_error = std::move(error);
  }
};

}  // namespace

// ScreenCaptureKitLimits::IsValid moved to screen_capture_kit_limits.cc so
// the LoginWindow capture supervisor can validate the same bounds without
// linking ScreenCaptureKit. Not duplicated: relocated.

class ScreenCaptureKitAdapter::Impl {
 public:
  static inline const void* const kRetargetQueueKey = &kRetargetQueueKey;
  static inline const void* const kAudioControlQueueKey = &kAudioControlQueueKey;

  struct AudioControlLifetime {
    std::mutex mutex;
    bool alive = true;
    Impl* impl = nullptr;
    dispatch_queue_t queue = nullptr;
    std::function<void()> pre_enqueue_hook;
  };

  Impl(common::WorkerGeneration generation,
       std::unique_ptr<ScreenCaptureKitBackend> capture_backend,
       ScreenCaptureKitLimits capture_limits)
      : worker_generation(generation),
        backend(std::move(capture_backend)),
        limits(capture_limits),
        delivery(std::make_shared<DeliveryState>()),
        audio_lifetime(std::make_shared<AudioControlLifetime>()) {
    delivery->max_pending_frames = limits.max_pending_frames;
    retarget_queue = dispatch_queue_create(
        "to.aidesk.remote-desktop.capture-retarget", DISPATCH_QUEUE_SERIAL);
    if (retarget_queue != nullptr) {
      dispatch_queue_set_specific(retarget_queue, kRetargetQueueKey,
                                  const_cast<void*>(kRetargetQueueKey),
                                  nullptr);
    }
    audio_control_queue = dispatch_queue_create(
        "to.aidesk.remote-desktop.capture-audio-control", DISPATCH_QUEUE_SERIAL);
    if (audio_control_queue != nullptr) {
      dispatch_queue_set_specific(audio_control_queue, kAudioControlQueueKey,
                                  const_cast<void*>(kAudioControlQueueKey),
                                  nullptr);
    }
    audio_lifetime->impl = this;
    audio_lifetime->queue = audio_control_queue;
  }

  ~Impl() {
    {
      std::lock_guard lock(audio_lifetime->mutex);
      audio_lifetime->alive = false;
      audio_lifetime->impl = nullptr;
      audio_lifetime->pre_enqueue_hook = {};
    }
    StopLocked(/*forget_pending_request=*/true);
    if (retarget_queue != nullptr &&
        dispatch_get_specific(kRetargetQueueKey) != kRetargetQueueKey) {
      dispatch_sync(retarget_queue, ^{
      });
    }
    if (audio_control_queue != nullptr &&
        dispatch_get_specific(kAudioControlQueueKey) != kAudioControlQueueKey) {
      dispatch_sync(audio_control_queue, ^{
      });
    }
  }

  [[nodiscard]] common::ReadinessState ProbeReadiness() {
    if (worker_generation == 0 || !backend || !limits.IsValid()) {
      std::lock_guard lock(delivery->mutex);
      delivery->last_error = {CaptureErrorCode::kStreamStartFailed,
                              "invalid ScreenCaptureKit adapter configuration"};
      return common::ReadinessState::kUnavailable;
    }
    const common::ReadinessState readiness = backend->ProbeReadiness();
    if (readiness != common::ReadinessState::kReady) {
      std::lock_guard lock(delivery->mutex);
      delivery->last_error = {
          CaptureErrorCode::kPermissionDenied,
          "Screen Recording permission is not currently granted"};
    }
    return readiness;
  }

  std::optional<common::DesktopTopology> EnumerateTopology() {
    if (ProbeReadiness() != common::ReadinessState::kReady) {
      return std::nullopt;
    }
    std::vector<ScreenCaptureKitBackendDisplay> backend_displays;
    CaptureError error;
    if (!backend->EnumerateDisplays(limits.enumeration_timeout_ms,
                                    limits.max_displays, &backend_displays,
                                    &error)) {
      std::lock_guard lock(delivery->mutex);
      delivery->last_error = std::move(error);
      return std::nullopt;
    }
    if (backend_displays.empty() ||
        backend_displays.size() > limits.max_displays) {
      std::lock_guard lock(delivery->mutex);
      delivery->last_error = {CaptureErrorCode::kNoPresentableDisplay,
                              "invalid ScreenCaptureKit display set"};
      return std::nullopt;
    }

    // The main display -- the one with the menu bar -- is the origin of the
    // global display space. It goes first: a new session shows it, and the
    // topology reports it as the primary display. Ordering by id alone made
    // whichever display macOS numbered lowest the "primary" one.
    std::sort(backend_displays.begin(), backend_displays.end(),
              [](const auto& left, const auto& right) {
                const bool left_main = IsMainDisplay(left);
                const bool right_main = IsMainDisplay(right);
                if (left_main != right_main) return left_main;
                return left.native_display_id < right.native_display_id;
              });
    std::unordered_map<std::string, ScreenCaptureKitBackendDisplay> next;
    common::DesktopTopology topology{
        .generation = worker_generation,
        .revision = topology_revision,
        .displays = {},
    };
    for (const auto& backend_display : backend_displays) {
      const std::string display_id =
          DisplayId(worker_generation, backend_display.native_display_id);
      common::DisplayTopology display{
          .display_id = display_id,
          .generation = worker_generation,
          .encoded_pixels = backend_display.encoded_pixels,
          .logical_input_bounds = backend_display.logical_input_bounds,
          .scale = backend_display.scale,
          .rotation = backend_display.rotation,
          .operations = {.selectable = true,
                         .set_mode = false,
                         .set_scale = false},
      };
      if (backend_display.native_display_id == 0 || !display.IsValid() ||
          !next.emplace(display_id, backend_display).second) {
        std::lock_guard lock(delivery->mutex);
        delivery->last_error = {CaptureErrorCode::kInvalidDisplay,
                                "ScreenCaptureKit returned invalid display metadata"};
        return std::nullopt;
      }
      topology.displays.push_back(std::move(display));
    }

    const bool changed = !EquivalentDisplays(displays, next);
    if (changed && !displays.empty()) {
      ++topology_revision;
    }
    topology.revision = topology_revision;
    displays = std::move(next);
    if (!topology.IsValid()) {
      std::lock_guard lock(delivery->mutex);
      delivery->last_error = {CaptureErrorCode::kInvalidDisplay,
                              "ScreenCaptureKit topology failed validation"};
      return std::nullopt;
    }
    {
      std::lock_guard lock(delivery->mutex);
      delivery->last_error = {};
    }
    return topology;
  }

  static bool EquivalentDisplays(
      const std::unordered_map<std::string, ScreenCaptureKitBackendDisplay>& left,
      const std::unordered_map<std::string, ScreenCaptureKitBackendDisplay>& right) {
    if (left.size() != right.size()) {
      return false;
    }
    for (const auto& [id, value] : left) {
      const auto it = right.find(id);
      if (it == right.end()) {
        return false;
      }
      const auto& other = it->second;
      if (value.native_display_id != other.native_display_id ||
          value.encoded_pixels.width != other.encoded_pixels.width ||
          value.encoded_pixels.height != other.encoded_pixels.height ||
          value.logical_input_bounds.x != other.logical_input_bounds.x ||
          value.logical_input_bounds.y != other.logical_input_bounds.y ||
          value.logical_input_bounds.width != other.logical_input_bounds.width ||
          value.logical_input_bounds.height != other.logical_input_bounds.height ||
          value.scale != other.scale || value.rotation != other.rotation ||
          value.cursor_supported != other.cursor_supported) {
        return false;
      }
    }
    return true;
  }

  bool Start(const common::DisplayTopology& display,
             common::CapturedFrameSink sink) {
    std::lock_guard stream_lock(stream_mutex);
    if (!sink || !display.IsValid() ||
        display.generation != worker_generation) {
      std::lock_guard lock(delivery->mutex);
      delivery->last_error = {CaptureErrorCode::kInvalidDisplay,
                              "capture start received an invalid display"};
      return false;
    }
    const auto found = displays.find(display.display_id);
    if (found == displays.end()) {
      std::lock_guard lock(delivery->mutex);
      delivery->last_error = {CaptureErrorCode::kInvalidDisplay,
                              "capture start requires a current enumerated display"};
      return false;
    }
    const auto& current = found->second;
    if (display.encoded_pixels.width != current.encoded_pixels.width ||
        display.encoded_pixels.height != current.encoded_pixels.height ||
        display.logical_input_bounds.x != current.logical_input_bounds.x ||
        display.logical_input_bounds.y != current.logical_input_bounds.y ||
        display.logical_input_bounds.width !=
            current.logical_input_bounds.width ||
        display.logical_input_bounds.height !=
            current.logical_input_bounds.height ||
        display.scale != current.scale || display.rotation != current.rotation) {
      std::lock_guard lock(delivery->mutex);
      delivery->last_error = {
          CaptureErrorCode::kInvalidDisplay,
          "capture start rejected stale display topology metadata"};
      return false;
    }
    // A size requested before the capture ran is kept (see SetOutputSize).
    StopLocked(/*forget_pending_request=*/false);

    CaptureError create_error;
    std::uint64_t generation = 0;
    std::uint64_t stream_token = 0;
    std::uint32_t target_frame_rate = limits.frame_rate;
    common::PixelFormat format = common::PixelFormat::kBgra8888;
    std::shared_ptr<imcodes::rd::AudioLoopbackBuffer> audio_buf;
    auto stream_gate = std::make_shared<std::atomic<bool>>(false);
    {
      std::lock_guard lock(request_mutex);
      generation = run_generation;
      stream_token = ++next_stream_token;
      format = pixel_format;
      audio_buf = audio_buffer;
      if (pending_frame_rate.has_value()) {
        target_frame_rate = *pending_frame_rate;
        pending_frame_rate.reset();
      }
    }
    delivery->BeginStart(generation, stream_token, std::move(sink));
    stream = backend->CreateStream(
        ScreenCaptureKitStreamConfiguration{
            .native_display_id = found->second.native_display_id,
            .encoded_pixels = display.encoded_pixels,
            .display_lookup_timeout_ms = limits.enumeration_timeout_ms,
            .frame_rate = target_frame_rate,
            .max_pending_frames = limits.max_pending_frames,
            .show_cursor = kEmbedRemoteCursorInVideo,
            .capture_audio = false,
            .audio_buffer = std::move(audio_buf),
            .audio_gate = stream_gate,
            .pixel_format = format,
        },
        FrameSinkFor(generation, stream_token),
        ErrorSinkFor(generation, stream_token), &create_error);
    if (!stream) {
      delivery->FailStartup(
          generation, stream_token,
          create_error.IsError()
              ? std::move(create_error)
              : CaptureError{CaptureErrorCode::kStreamStartFailed,
                             "ScreenCaptureKit stream creation failed"});
      return false;
    }
    std::string start_error;
    if (!stream->Start(limits.stream_start_timeout_ms, &start_error)) {
      delivery->FailStartup(
          generation, stream_token,
          {CaptureErrorCode::kStreamStartFailed,
           start_error.empty() ? "ScreenCaptureKit stream start failed"
                               : std::move(start_error)});
      stream->Stop(limits.stream_stop_timeout_ms);
      stream.reset();
      return false;
    }
    std::string first_frame_error;
    if (!stream->WaitForFirstFrame(limits.first_frame_timeout_ms,
                                   &first_frame_error)) {
      delivery->FailStartup(
          generation, stream_token,
          {CaptureErrorCode::kFirstFrameTimedOut,
           first_frame_error.empty()
               ? "ScreenCaptureKit first frame did not arrive before deadline"
               : std::move(first_frame_error)});
      stream->Stop(limits.stream_stop_timeout_ms);
      stream.reset();
      return false;
    }
    {
      // The stream was created at the display's native size; a later
      // SetOutputSize() may switch it to a smaller one.
      std::lock_guard lock(request_mutex);
      running = true;
      ++stream_instance_generation;
      active_audio_gate = std::move(stream_gate);
      committed_audio_enabled = false;
      committed_stream_generation = stream_instance_generation;
      native_size = display.encoded_pixels;
      native_display_id = found->second.native_display_id;
      requested_size = display.encoded_pixels;
      current_size = display.encoded_pixels;
      requested_frame_rate = target_frame_rate;
      current_frame_rate = target_frame_rate;
    }
    output_size.store(0, std::memory_order_release);
    // Apply a size requested while the capture was not yet running (the encoder
    // can be reconfigured between its own Configure and this Start).
    std::optional<common::PixelSize> early;
    {
      std::lock_guard lock(request_mutex);
      early = pending_request;
      pending_request.reset();
    }
    if (early.has_value()) (void)SetOutputSize(*early);
    return true;
  }

  void Stop() noexcept {
    std::lock_guard stream_lock(stream_mutex);
    StopLocked(/*forget_pending_request=*/true);
  }

  // --- Output-size capture -------------------------------------------------
  //
  // Only a backend that reports SupportsOutputSize() (CGDisplayStream) takes
  // part. The switch is make-before-break: a stream at the new size is started
  // and must deliver a frame before the old one is stopped, so the picture
  // never stops, and a failed switch keeps the old stream running.

  [[nodiscard]] bool SupportsOutputSize() const noexcept {
    return backend != nullptr && backend->SupportsOutputSize();
  }

  bool SetPixelFormat(common::PixelFormat format) {
    if (backend == nullptr || !backend->SupportsPixelFormat(format)) return false;
    std::lock_guard lock(request_mutex);
    // A running stream keeps the format it was created with.
    if (running) return false;
    pixel_format = format;
    return true;
  }

  [[nodiscard]] bool SupportsAudio() const noexcept {
    return backend != nullptr && backend->SupportsAudio();
  }

  void SetAudioBuffer(std::shared_ptr<imcodes::rd::AudioLoopbackBuffer> buffer) {
    std::lock_guard lock(request_mutex);
    audio_buffer = std::move(buffer);
  }

  void SetAudioEnabledAsync(
      bool enabled,
      std::function<void(bool)> completion) noexcept {
    if (!SupportsAudio()) {
      std::vector<std::function<void(bool)>> cancel_waiters;
      {
        std::lock_guard lock(request_mutex);
        desired_audio_enabled = false;
        ++audio_intent_seq;
        committed_audio_enabled = false;
        if (active_audio_gate) {
          active_audio_gate->store(false, std::memory_order_release);
        }
        for (auto& w : audio_waiters) {
          if (w.second) cancel_waiters.push_back(std::move(w.second));
        }
        audio_waiters.clear();
      }
      for (auto& cb : cancel_waiters) cb(false);
      if (completion) completion(false);
      return;
    }

    bool invoke_immediately = false;
    bool immediate_value = false;
    bool should_kick = false;
    {
      std::lock_guard lock(request_mutex);
      if (!enabled) {
        if (active_audio_gate) {
          active_audio_gate->store(false, std::memory_order_release);
        }
        committed_audio_enabled = false;
      }
      if (!running) {
        desired_audio_enabled = false;
        ++audio_intent_seq;
        committed_audio_enabled = false;
        invoke_immediately = true;
        immediate_value = false;
      } else if (!audio_configure_in_flight &&
                 committed_audio_enabled == enabled &&
                 desired_audio_enabled == enabled &&
                 committed_stream_generation == stream_instance_generation) {
        if (active_audio_gate) {
          active_audio_gate->store(enabled, std::memory_order_release);
        }
        invoke_immediately = true;
        immediate_value = enabled;
      } else {
        if (enabled != desired_audio_enabled || !audio_configure_in_flight) {
          ++audio_intent_seq;
          desired_audio_enabled = enabled;
        }
        if (completion) {
          audio_waiters.emplace_back(audio_intent_seq, std::move(completion));
        }
        if (!audio_configure_in_flight) {
          audio_configure_in_flight = true;
          should_kick = true;
        }
      }
    }
    if (invoke_immediately) {
      if (completion) completion(immediate_value);
      return;
    }
    if (should_kick && audio_control_queue != nullptr) {
      std::shared_ptr<AudioControlLifetime> lifetime = audio_lifetime;
      dispatch_async(audio_control_queue, ^{
        ProcessAudioConfig(lifetime);
      });
    }
  }

  [[nodiscard]] static std::uint64_t PackSize(common::PixelSize size) noexcept {
    return (static_cast<std::uint64_t>(size.width) << 32) | size.height;
  }

  bool SetOutputSize(common::PixelSize size) {
    if (!SupportsOutputSize() || !size.IsValid()) return false;
    std::uint64_t generation = 0;
    {
      std::lock_guard lock(request_mutex);
      if (!running) {
        // Not capturing yet: remember the request and apply it when Start()
        // finishes, so a ladder size chosen early is not lost until the next
        // quality update (which a stable link may never send).
        pending_request = size;
        return false;
      }
      // Never upscale: the native size is the ceiling in both dimensions.
      size.width = std::min(size.width, native_size.width);
      size.height = std::min(size.height, native_size.height);
      if (size.width == requested_size.width &&
          size.height == requested_size.height) {
        return true;
      }
      requested_size = size;
      generation = run_generation;
    }
    dispatch_async(retarget_queue, ^{
      Retarget(generation);
    });
    return true;
  }

  [[nodiscard]] std::optional<common::PixelSize> OutputSize() const noexcept {
    const std::uint64_t packed = output_size.load(std::memory_order_acquire);
    if (packed == 0) return std::nullopt;
    return common::PixelSize{static_cast<std::uint32_t>(packed >> 32),
                             static_cast<std::uint32_t>(packed & 0xffffffffU)};
  }

  bool SetFrameRate(std::uint32_t frame_rate) {
    const std::uint32_t clamped =
        frame_rate == 0 ? 240u : std::min<std::uint32_t>(frame_rate, 240u);
    std::uint64_t generation = 0;
    {
      std::lock_guard lock(request_mutex);
      if (!running) {
        pending_frame_rate = clamped;
        return true;
      }
      if (clamped == requested_frame_rate) return true;
      requested_frame_rate = clamped;
      generation = run_generation;
    }
    dispatch_async(retarget_queue, ^{
      Retarget(generation);
    });
    return true;
  }

  // The new stream is created, started and given its first frame WITHOUT
  // holding `stream_mutex`, so a Stop() or Start() arriving meanwhile never
  // waits for it. Only the final swap takes the lock, and it re-checks that the
  // capture it was started for is still the running one.
  void Retarget(std::uint64_t generation) {
    common::PixelSize target;
    common::PixelSize current;
    common::PixelSize native;
    std::uint32_t target_fps = limits.frame_rate;
    std::uint32_t current_fps = limits.frame_rate;
    std::uint32_t display_id = 0;
    bool show_cursor = kEmbedRemoteCursorInVideo;
    common::PixelFormat format = common::PixelFormat::kBgra8888;
    bool capture_audio = false;
    std::shared_ptr<imcodes::rd::AudioLoopbackBuffer> audio_buf;
    std::uint64_t fresh_token = 0;
    {
      std::lock_guard lock(request_mutex);
      if (!running || generation != run_generation) return;
      target = requested_size;
      current = current_size;
      target_fps = requested_frame_rate > 0 ? requested_frame_rate : limits.frame_rate;
      current_fps = current_frame_rate > 0 ? current_frame_rate : limits.frame_rate;
      native = native_size;
      display_id = native_display_id;
      show_cursor = kEmbedRemoteCursorInVideo;
      format = pixel_format;
      capture_audio = desired_audio_enabled;
      audio_buf = audio_buffer;
      if (!(target.width == current.width && target.height == current.height &&
            target_fps == current_fps)) {
        fresh_token = ++next_stream_token;
      }
    }
    if (fresh_token == 0) {
      return;
    }

    CaptureError create_error;
    // Register warmup candidate identity before CreateStream so any startup
    // error emitted during Start/WaitForFirstFrame or right before handoff is
    // recorded on the candidate without disturbing the healthy running stream.
    delivery->BeginCandidate(generation, fresh_token);
    auto fresh_gate = std::make_shared<std::atomic<bool>>(false);
    std::shared_ptr<ScreenCaptureKitBackendStream> fresh = backend->CreateStream(
        ScreenCaptureKitStreamConfiguration{
            .native_display_id = display_id,
            .encoded_pixels = target,
            .display_lookup_timeout_ms = limits.enumeration_timeout_ms,
            .frame_rate = target_fps,
            .max_pending_frames = limits.max_pending_frames,
            .show_cursor = show_cursor,
            .capture_audio = capture_audio,
            .audio_buffer = std::move(audio_buf),
            .audio_gate = fresh_gate,
            .pixel_format = format,
        },
        FrameSinkFor(generation, fresh_token),
        ErrorSinkFor(generation, fresh_token), &create_error);
    std::string error;
    const std::uint32_t start_ms =
        std::min(limits.stream_start_timeout_ms, kRetargetStreamTimeoutMs);
    const std::uint32_t frame_ms =
        std::min(limits.first_frame_timeout_ms, kRetargetStreamTimeoutMs);
    if (!fresh || !fresh->Start(start_ms, &error) ||
        !fresh->WaitForFirstFrame(frame_ms, &error)) {
      delivery->ClearCandidate(generation, fresh_token);
      if (fresh) fresh->Stop(limits.stream_stop_timeout_ms);
      // Keep the running stream, and let a later request try again.
      std::lock_guard lock(request_mutex);
      if (generation == run_generation &&
          requested_size.width == target.width &&
          requested_size.height == target.height &&
          requested_frame_rate == target_fps) {
        requested_size = current_size;
        requested_frame_rate = current_frame_rate;
      }
      return;
    }

    std::shared_ptr<ScreenCaptureKitBackendStream> previous;
    std::shared_ptr<imcodes::rd::AudioLoopbackBuffer> retarget_audio_buf;
    std::shared_ptr<std::atomic<bool>> promoted_audio_gate;
    bool retarget_clear_audio = false;
    bool retarget_promote_audio = false;
    bool kick_audio_reconcile = false;
    {
      std::lock_guard stream_lock(stream_mutex);
      bool still_running = false;
      bool commit_retarget = false;
      {
        std::lock_guard lock(request_mutex);
        still_running = running && generation == run_generation;
        if (still_running && stream) {
          // Verify under `delivery->mutex` that the candidate did not suffer a
          // terminal error after its first frame and atomically switch active
          // stream ownership to `fresh_token` in one critical section.
          commit_retarget =
              delivery->TryCommitRetargetCandidate(generation, fresh_token);
          if (!commit_retarget &&
              requested_size.width == target.width &&
              requested_size.height == target.height &&
              requested_frame_rate == target_fps) {
            requested_size = current_size;
            requested_frame_rate = current_frame_rate;
          }
        } else {
          delivery->ClearCandidate(generation, fresh_token);
        }
        if (commit_retarget) {
          current_size = target;
          current_frame_rate = target_fps;
          if (active_audio_gate) {
            active_audio_gate->store(false, std::memory_order_release);
          }
          previous = std::move(stream);
          stream = std::move(fresh);
          ++stream_instance_generation;
          active_audio_gate = fresh_gate;
          retarget_audio_buf = audio_buffer;
          if (desired_audio_enabled == capture_audio && capture_audio &&
              stream->SupportsAudio()) {
            // Keep fresh_gate closed until AudioLoopbackBuffer::SetEnabled(false)
            // synchronizes under AudioLoopbackBuffer::mutex_ with any in-flight
            // callback from the old stream and drains stale samples.
            fresh_gate->store(false, std::memory_order_release);
            retarget_clear_audio = true;
            retarget_promote_audio = true;
            promoted_audio_gate = fresh_gate;
            committed_audio_enabled = true;
            committed_stream_generation = stream_instance_generation;
          } else if (!desired_audio_enabled && !capture_audio) {
            fresh_gate->store(false, std::memory_order_release);
            retarget_clear_audio = true;
            committed_audio_enabled = false;
            committed_stream_generation = stream_instance_generation;
          } else {
            fresh_gate->store(false, std::memory_order_release);
            retarget_clear_audio = true;
            committed_audio_enabled = false;
            committed_stream_generation = 0;
            if (!audio_configure_in_flight) {
              audio_configure_in_flight = true;
              kick_audio_reconcile = true;
            }
          }
          const bool is_native =
              target.width == native.width && target.height == native.height;
          output_size.store(is_native ? 0 : PackSize(target),
                            std::memory_order_release);
        }
      }
      if (commit_retarget && retarget_audio_buf != nullptr &&
          retarget_clear_audio) {
        retarget_audio_buf->Clear();
        if (retarget_promote_audio && promoted_audio_gate != nullptr) {
          promoted_audio_gate->store(true, std::memory_order_release);
        }
      }
    }
    if (kick_audio_reconcile && audio_control_queue != nullptr) {
      std::shared_ptr<AudioControlLifetime> lifetime = audio_lifetime;
      dispatch_async(audio_control_queue, ^{
        ProcessAudioConfig(lifetime);
      });
    }
    // Whichever stream lost (the old one, or a fresh one the capture outlived)
    // is stopped outside the lock.
    if (previous) {
      previous->Stop(limits.stream_stop_timeout_ms);
    } else if (fresh) {
      fresh->Stop(limits.stream_stop_timeout_ms);
    }
  }

  const common::WorkerGeneration worker_generation;
  std::unique_ptr<ScreenCaptureKitBackend> backend;
  const ScreenCaptureKitLimits limits;
  std::shared_ptr<DeliveryState> delivery;
  common::TopologyRevision topology_revision = 1;
  std::unordered_map<std::string, ScreenCaptureKitBackendDisplay> displays;
  // Guards `stream` (Start/Stop/Retarget); never held by a frame callback.
  std::mutex stream_mutex;
  std::shared_ptr<ScreenCaptureKitBackendStream> stream;

  void SetAudioCompletionPreEnqueueHookForTest(std::function<void()> hook) {
    std::lock_guard lock(audio_lifetime->mutex);
    audio_lifetime->pre_enqueue_hook = std::move(hook);
  }

  void SetSinkCallbackHookForTest(std::function<void()> hook) {
    std::lock_guard lock(delivery->mutex);
    delivery->pre_sink_callback_hook = std::move(hook);
  }

 private:
  static constexpr std::uint32_t kRetargetStreamTimeoutMs = 1'500;

  // Stream identity (`active_generation`, `active_stream_token`, and warmup
  // `candidate_*`) is published, invalidated, and verified under the same
  // `delivery->mutex` critical section as `sink` / `accepting` / `last_error`
  // updates, so retired or failed-candidate callbacks paused across a switch
  // cannot deliver late frames or fail the new stream.
  ScreenCaptureKitBackendFrameSink FrameSinkFor(std::uint64_t generation,
                                                std::uint64_t stream_token) {
    return [delivery = delivery, generation,
            stream_token](common::CapturedFrame frame) {
      if (auto hook = delivery->CopyPreSinkCallbackHook()) {
        hook();
      }
      delivery->Deliver(generation, stream_token, std::move(frame));
    };
  }

  ScreenCaptureKitBackendErrorSink ErrorSinkFor(std::uint64_t generation,
                                                std::uint64_t stream_token) {
    return [delivery = delivery, generation,
            stream_token](CaptureError error) {
      if (auto hook = delivery->CopyPreSinkCallbackHook()) {
        hook();
      }
      delivery->HandleStreamError(generation, stream_token, std::move(error));
    };
  }

  void PrepareAudioConfigLocked(
      std::shared_ptr<ScreenCaptureKitBackendStream>* out_stream,
      bool* out_target,
      std::uint64_t* out_target_seq,
      std::uint64_t* out_captured_gen,
      std::uint64_t* out_dispatch_token,
      std::shared_ptr<std::atomic<bool>>* out_target_gate,
      std::vector<std::function<void(bool)>>* out_fail_waiters) {
    std::lock_guard stream_lock(stream_mutex);
    std::lock_guard req_lock(request_mutex);
    if (!running || !stream || !stream->SupportsAudio()) {
      desired_audio_enabled = false;
      committed_audio_enabled = false;
      audio_configure_in_flight = false;
      ++in_flight_audio_token;
      if (active_audio_gate) {
        active_audio_gate->store(false, std::memory_order_release);
      }
      for (auto& w : audio_waiters) {
        if (w.second) out_fail_waiters->push_back(std::move(w.second));
      }
      audio_waiters.clear();
      return;
    }
    *out_stream = stream;
    *out_target = desired_audio_enabled;
    *out_target_seq = audio_intent_seq;
    *out_captured_gen = stream_instance_generation;
    *out_dispatch_token = ++in_flight_audio_token;
    *out_target_gate = active_audio_gate;
    if (!(*out_target) && *out_target_gate) {
      (*out_target_gate)->store(false, std::memory_order_release);
    }
  }

  void ApplyAudioConfigCompletedLocked(
      bool target,
      std::uint64_t target_seq,
      std::uint64_t captured_gen,
      std::uint64_t dispatch_token,
      const std::shared_ptr<std::atomic<bool>>& target_gate,
      bool ok,
      std::vector<std::pair<std::function<void(bool)>, bool>>* out_callbacks,
      bool* out_re_dispatch) {
    std::lock_guard lock(request_mutex);
    if (dispatch_token != in_flight_audio_token) {
      return;
    }
    const bool same_stream = running &&
                             captured_gen == stream_instance_generation &&
                             target_gate == active_audio_gate;
    const bool is_latest =
        target_seq == audio_intent_seq && target == desired_audio_enabled;

    if (same_stream && is_latest) {
      audio_configure_in_flight = false;
      const bool active_now = target && ok;
      committed_audio_enabled = active_now;
      committed_stream_generation = captured_gen;
      if (!active_now) {
        desired_audio_enabled = false;
      }
      if (active_audio_gate) {
        active_audio_gate->store(active_now, std::memory_order_release);
      }
      for (auto& w : audio_waiters) {
        if (w.second) out_callbacks->emplace_back(std::move(w.second), active_now);
      }
      audio_waiters.clear();
      return;
    }

    std::vector<std::pair<std::uint64_t, std::function<void(bool)>>> kept;
    for (auto& w : audio_waiters) {
      if (w.first < audio_intent_seq || !running) {
        if (w.second) out_callbacks->emplace_back(std::move(w.second), false);
      } else {
        kept.push_back(std::move(w));
      }
    }
    audio_waiters = std::move(kept);
    if (running &&
        (desired_audio_enabled != committed_audio_enabled ||
         (desired_audio_enabled &&
          committed_stream_generation != stream_instance_generation) ||
         !audio_waiters.empty())) {
      *out_re_dispatch = true;
    } else {
      audio_configure_in_flight = false;
      if (!running || !desired_audio_enabled) {
        committed_audio_enabled = false;
        if (active_audio_gate) {
          active_audio_gate->store(false, std::memory_order_release);
        }
      }
    }
  }

  static void ProcessAudioConfig(
      const std::shared_ptr<AudioControlLifetime>& lifetime) {
    std::shared_ptr<ScreenCaptureKitBackendStream> local_stream;
    bool target = false;
    std::uint64_t target_seq = 0;
    std::uint64_t captured_gen = 0;
    std::uint64_t dispatch_token = 0;
    std::shared_ptr<std::atomic<bool>> target_gate;
    std::vector<std::function<void(bool)>> fail_waiters;
    {
      std::lock_guard life_lock(lifetime->mutex);
      if (!lifetime->alive || lifetime->impl == nullptr) {
        return;
      }
      lifetime->impl->PrepareAudioConfigLocked(
          &local_stream, &target, &target_seq, &captured_gen, &dispatch_token,
          &target_gate, &fail_waiters);
    }
    for (auto& cb : fail_waiters) cb(false);
    if (!local_stream) return;

    local_stream->SetAudioEnabledAsync(
        target,
        [lifetime, target, target_seq, captured_gen, dispatch_token,
         target_gate](bool ok) {
          dispatch_queue_t queue = nullptr;
          std::function<void()> pre_enqueue_hook;
          {
            std::lock_guard life_lock(lifetime->mutex);
            if (!lifetime->alive || lifetime->impl == nullptr ||
                lifetime->queue == nullptr) {
              return;
            }
            queue = lifetime->queue;
            pre_enqueue_hook = lifetime->pre_enqueue_hook;
          }
          if (pre_enqueue_hook) {
            pre_enqueue_hook();
          }
          dispatch_async(queue, ^{
            OnAudioConfigCompleted(lifetime, target, target_seq, captured_gen,
                                   dispatch_token, target_gate, ok);
          });
        });
  }

  static void OnAudioConfigCompleted(
      const std::shared_ptr<AudioControlLifetime>& lifetime,
      bool target,
      std::uint64_t target_seq,
      std::uint64_t captured_gen,
      std::uint64_t dispatch_token,
      std::shared_ptr<std::atomic<bool>> target_gate,
      bool ok) {
    std::vector<std::pair<std::function<void(bool)>, bool>> callbacks;
    bool re_dispatch = false;
    {
      std::lock_guard life_lock(lifetime->mutex);
      if (!lifetime->alive || lifetime->impl == nullptr) {
        return;
      }
      lifetime->impl->ApplyAudioConfigCompletedLocked(
          target, target_seq, captured_gen, dispatch_token, target_gate, ok,
          &callbacks, &re_dispatch);
    }
    if (re_dispatch) {
      ProcessAudioConfig(lifetime);
    }
    for (auto& [cb, value] : callbacks) {
      cb(value);
    }
  }

  void StopLocked(bool forget_pending_request) noexcept {
    std::vector<std::function<void(bool)>> cancel_waiters;
    std::shared_ptr<imcodes::rd::AudioLoopbackBuffer> stop_audio_buf;
    {
      std::lock_guard lock(request_mutex);
      running = false;
      ++run_generation;
      ++stream_instance_generation;
      desired_audio_enabled = false;
      ++audio_intent_seq;
      committed_audio_enabled = false;
      committed_stream_generation = 0;
      audio_configure_in_flight = false;
      ++in_flight_audio_token;
      if (active_audio_gate) {
        active_audio_gate->store(false, std::memory_order_release);
        active_audio_gate.reset();
      }
      stop_audio_buf = audio_buffer;
      for (auto& w : audio_waiters) {
        if (w.second) cancel_waiters.push_back(std::move(w.second));
      }
      audio_waiters.clear();
      if (forget_pending_request) {
        pending_request.reset();
        pending_frame_rate.reset();
      }
      // Revoke active delivery identity atomically with running/generation
      // teardown before clearing audio state or invoking cancellation callbacks.
      delivery->StopAccepting();
    }
    if (stop_audio_buf != nullptr) {
      stop_audio_buf->Clear();
    }
    for (auto& cb : cancel_waiters) {
      cb(false);
    }
    output_size.store(0, std::memory_order_release);
    if (stream) {
      stream->Stop(limits.stream_stop_timeout_ms);
      stream.reset();
    }
  }

  // State of the running capture, for output-size and audio switching.
  // Leaf lock relative to `stream_mutex`; never held across backend calls.
  std::mutex request_mutex;
  std::shared_ptr<AudioControlLifetime> audio_lifetime;
  bool running = false;
  std::uint64_t run_generation = 0;
  std::uint64_t stream_instance_generation = 0;
  std::uint64_t next_stream_token = 0;
  // An output size / frame rate requested while not running; applied at Start().
  std::optional<common::PixelSize> pending_request;
  std::optional<std::uint32_t> pending_frame_rate;
  std::uint32_t requested_frame_rate = 0;
  std::uint32_t current_frame_rate = 0;
  // What the streams deliver; changed only while not running.
  common::PixelFormat pixel_format = common::PixelFormat::kBgra8888;
  bool desired_audio_enabled = false;
  std::uint64_t audio_intent_seq = 0;
  bool committed_audio_enabled = false;
  std::uint64_t committed_stream_generation = 0;
  bool audio_configure_in_flight = false;
  std::uint64_t in_flight_audio_token = 0;
  std::vector<std::pair<std::uint64_t, std::function<void(bool)>>>
      audio_waiters;
  std::shared_ptr<std::atomic<bool>> active_audio_gate;
  std::shared_ptr<imcodes::rd::AudioLoopbackBuffer> audio_buffer;
  common::PixelSize native_size;
  common::PixelSize requested_size;
  common::PixelSize current_size;
  std::uint32_t native_display_id = 0;
  // (width << 32) | height of the stream's output when it is not the native
  // size; 0 = native. Read per frame without locking.
  std::atomic<std::uint64_t> output_size{0};
  dispatch_queue_t retarget_queue = nullptr;
  dispatch_queue_t audio_control_queue = nullptr;
};

std::unique_ptr<ScreenCaptureKitBackend> CreateAppleScreenCaptureKitBackend() {
  return std::make_unique<AppleScreenCaptureKitBackend>();
}

ScreenCaptureKitAdapter::ScreenCaptureKitAdapter(
    common::WorkerGeneration worker_generation,
    ScreenCaptureKitLimits limits)
    : ScreenCaptureKitAdapter(worker_generation,
                              CreateAppleScreenCaptureKitBackend(),
                              limits) {}

ScreenCaptureKitAdapter::ScreenCaptureKitAdapter(
    common::WorkerGeneration worker_generation,
    std::unique_ptr<ScreenCaptureKitBackend> backend,
    ScreenCaptureKitLimits limits)
    : impl_(std::make_unique<Impl>(worker_generation, std::move(backend),
                                   limits)) {}

ScreenCaptureKitAdapter::~ScreenCaptureKitAdapter() { Stop(); }

common::ReadinessState ScreenCaptureKitAdapter::ProbeReadiness() {
  return impl_->ProbeReadiness();
}

std::optional<common::DesktopTopology>
ScreenCaptureKitAdapter::EnumerateTopology() {
  return impl_->EnumerateTopology();
}

bool ScreenCaptureKitAdapter::SelectDisplay(std::string_view display_id) {
  const auto found = impl_->displays.find(std::string(display_id));
  return found != impl_->displays.end();
}

bool ScreenCaptureKitAdapter::SetMode(std::string_view display_id,
                                      common::PixelSize pixels) {
  (void)display_id;
  (void)pixels;
  return false;
}

bool ScreenCaptureKitAdapter::SetScale(std::string_view display_id,
                                       double scale) {
  (void)display_id;
  (void)scale;
  return false;
}

bool ScreenCaptureKitAdapter::Start(const common::DisplayTopology& display,
                                    common::CapturedFrameSink sink) {
  return impl_->Start(display, std::move(sink));
}

void ScreenCaptureKitAdapter::Stop() noexcept { impl_->Stop(); }

bool ScreenCaptureKitAdapter::SupportsOutputSize() const noexcept {
  return impl_->SupportsOutputSize();
}

bool ScreenCaptureKitAdapter::SetOutputSize(common::PixelSize size) {
  return impl_->SetOutputSize(size);
}

std::optional<common::PixelSize> ScreenCaptureKitAdapter::OutputSize()
    const noexcept {
  return impl_->OutputSize();
}

bool ScreenCaptureKitAdapter::SetFrameRate(std::uint32_t frame_rate) {
  return impl_->SetFrameRate(frame_rate);
}

bool ScreenCaptureKitAdapter::SetPixelFormat(common::PixelFormat format) {
  return impl_->SetPixelFormat(format);
}

bool ScreenCaptureKitAdapter::SupportsAudio() const noexcept {
  return impl_->SupportsAudio();
}

void ScreenCaptureKitAdapter::SetAudioBuffer(
    std::shared_ptr<imcodes::rd::AudioLoopbackBuffer> buffer) {
  impl_->SetAudioBuffer(std::move(buffer));
}

void ScreenCaptureKitAdapter::SetAudioEnabledAsync(
    bool enabled,
    std::function<void(bool active_enabled)> completion) noexcept {
  impl_->SetAudioEnabledAsync(enabled, std::move(completion));
}

void ScreenCaptureKitAdapter::SetAudioCompletionPreEnqueueHookForTest(
    std::function<void()> hook) {
  impl_->SetAudioCompletionPreEnqueueHookForTest(std::move(hook));
}

void ScreenCaptureKitAdapter::SetSinkCallbackHookForTest(
    std::function<void()> hook) {
  impl_->SetSinkCallbackHookForTest(std::move(hook));
}

bool ScreenCaptureKitAdapter::CursorCaptureSupported(
    std::string_view display_id) const noexcept {
  const auto found = impl_->displays.find(std::string(display_id));
  return found != impl_->displays.end() && found->second.cursor_supported;
}

CaptureError ScreenCaptureKitAdapter::LastError() const {
  std::lock_guard lock(impl_->delivery->mutex);
  return impl_->delivery->last_error;
}

ScreenCaptureKitStatistics ScreenCaptureKitAdapter::Statistics() const {
  std::lock_guard lock(impl_->delivery->mutex);
  return impl_->delivery->statistics;
}

namespace screen_capture_kit_detail {

NativeFrameStorageForTest CreateNativeFrameStorageWithPinProbeForTest(
    const void* opaque_buffer) {
  auto storage = std::make_shared<PixelBufferStorage>(
      static_cast<CVPixelBufferRef>(const_cast<void*>(opaque_buffer)));
  std::weak_ptr<const PixelBufferStorage> weak_storage = storage;
  return {
      std::move(storage),
      [weak_storage = std::move(weak_storage)]() noexcept -> std::uint32_t {
        const auto locked = weak_storage.lock();
        return locked != nullptr ? locked->ActiveNativePinsForTest() : 0;
      },
  };
}

std::shared_ptr<const common::FrameStorage> CreateNativeFrameStorageForTest(
    const void* opaque_buffer) {
  return CreateNativeFrameStorageWithPinProbeForTest(opaque_buffer).storage;
}

}  // namespace screen_capture_kit_detail

}  // namespace imcodes::remote_desktop::macos
