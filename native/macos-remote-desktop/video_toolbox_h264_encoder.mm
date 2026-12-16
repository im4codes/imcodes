#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <Foundation/Foundation.h>
#import <VideoToolbox/VideoToolbox.h>

#include "video_toolbox_h264_encoder.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstring>
#include <functional>
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <unordered_map>
#include <utility>
#include <vector>

#include "../remote-desktop-common/encode_speed_governor.h"
#include "../remote-desktop-common/static_refresh_policy.h"

namespace imcodes::remote_desktop::macos {
namespace {

thread_local video_toolbox_detail::ZeroCopyFailureModeForTest
    g_zero_copy_failure_mode_for_test =
        video_toolbox_detail::ZeroCopyFailureModeForTest::kNone;
thread_local bool g_fail_data_rate_limits_for_test = false;

struct ZeroCopyCallbackGateControl {
  std::mutex mutex;
  std::condition_variable cv;
  bool fail_callback = false;
  bool entered = false;
  bool released = false;
};

std::mutex& ZeroCopyCallbackGateMutex() {
  static auto* mutex = new std::mutex();
  return *mutex;
}

std::shared_ptr<ZeroCopyCallbackGateControl>& ActiveZeroCopyCallbackGateSlot() {
  static auto* slot = new std::shared_ptr<ZeroCopyCallbackGateControl>();
  return *slot;
}

constexpr std::uint32_t kMaximumPendingFrames = 8;
constexpr std::uint32_t kMaximumDimension = 16'384;
constexpr std::uint32_t kMaximumFrameRate = 240;
constexpr std::uint32_t kMinimumBitrateBps = 100'000;
constexpr std::uint32_t kMaximumBitrateBps = imcodes::rd::kMaxViewerVideoBitrateBps;
// ApplyEncodeBacklogPressure's own internal cap (quality_ladder.cc) makes
// anything above it equivalent, so this just needs to be at least that high
// to avoid clamping the counter's climb before the pressure function would
// have flattened out anyway.
constexpr std::uint32_t kMaxTrackedBacklogPressure = 24;
// A resolution/fps change costs a keyframe and a full VTCompressionSession
// rebuild -- expensive, and backlog_pressure can sit right at a
// quality-ladder threshold under real, mixed accept/drop traffic, nudging
// back and forth by +-1 or +-2 on nearly every frame. Without a floor on how
// often a *backlog-driven* resolution change can actually land, that
// oscillation turns into a session rebuilt on close to every Reconfigure()
// call -- the discounted bitrate alone (no resolution change) is cheap and
// stays uncooled below.
constexpr std::chrono::milliseconds kBacklogResolutionChangeCooldown{1'500};
constexpr std::array<std::byte, 4> kAnnexBStartCode = {
    std::byte{0}, std::byte{0}, std::byte{0}, std::byte{1}};

std::string StatusMessage(std::string_view operation, OSStatus status) {
  return std::string(operation) + " failed with OSStatus " +
         std::to_string(status);
}

bool IsValidConfiguration(const common::EncoderConfiguration& configuration,
                          const VideoToolboxEncoderLimits& limits) {
  return configuration.encoded_pixels.IsValid() &&
         configuration.encoded_pixels.width <= limits.max_dimension &&
         configuration.encoded_pixels.height <= limits.max_dimension &&
         (configuration.encoded_pixels.width & 1U) == 0 &&
         (configuration.encoded_pixels.height & 1U) == 0 &&
         configuration.frame_rate > 0 &&
         configuration.frame_rate <= kMaximumFrameRate &&
         configuration.bitrate_bps >= kMinimumBitrateBps &&
         configuration.bitrate_bps <= kMaximumBitrateBps;
}

CFStringRef ProfileLevel(common::H264Profile profile) {
  switch (profile) {
    case common::H264Profile::kConstrainedBaseline:
      return kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel;
    case common::H264Profile::kMain:
      return kVTProfileLevel_H264_Main_AutoLevel;
    case common::H264Profile::kHigh:
      return kVTProfileLevel_H264_High_AutoLevel;
  }
  return nullptr;
}

bool SetProperty(VTCompressionSessionRef session,
                 CFStringRef key,
                 CFTypeRef value,
                 VideoToolboxEncoderError* error) {
  const OSStatus status = VTSessionSetProperty(session, key, value);
  if (status == noErr) {
    return true;
  }
  if (error != nullptr) {
    *error = {VideoToolboxEncoderErrorCode::kEncoderPropertyRejected,
              StatusMessage("VTSessionSetProperty", status)};
  }
  return false;
}

template <typename Integer>
CFNumberRef Number(Integer value) {
  if constexpr (sizeof(Integer) <= sizeof(std::int32_t)) {
    const std::int32_t converted = static_cast<std::int32_t>(value);
    return CFNumberCreate(kCFAllocatorDefault, kCFNumberSInt32Type, &converted);
  } else {
    const std::int64_t converted = static_cast<std::int64_t>(value);
    return CFNumberCreate(kCFAllocatorDefault, kCFNumberSInt64Type, &converted);
  }
}

bool UsingHardwareEncoder(VTCompressionSessionRef session,
                          bool* using_hardware) {
  if (using_hardware == nullptr) {
    return false;
  }
  CFTypeRef value = nullptr;
  const OSStatus status = VTSessionCopyProperty(
      session, kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder,
      kCFAllocatorDefault, &value);
  // NOT SUPPORTED IS AN ANSWER, NOT AN ERROR.
  //
  // Measured on a Mac Pro 6,1 running macOS 12.7.6: a software-only H.264
  // session creates successfully (status 0) but this property returns
  // kVTPropertyNotSupportedErr (-12900) with no value. VideoToolbox only
  // publishes the key when it has something to report.
  //
  // Treating that as a failure rejected every software session on that host,
  // so `encoder` stayed false and the runtime profile resolved to
  // `unavailable` on a machine that encodes fine. An absent key means
  // VideoToolbox is NOT claiming hardware acceleration, which is exactly
  // `using_hardware = false`.
  //
  // This stays fail-closed for hardware: the caller demands an AFFIRMATIVE
  // true before it will accept a hardware session, so an unsupported property
  // still rejects the hardware kind. Only the software kind, which requires
  // `using_hardware` to be false, is unblocked.
  if (status == kVTPropertyNotSupportedErr) {
    if (value != nullptr) {
      CFRelease(value);
    }
    *using_hardware = false;
    return true;
  }
  if (status != noErr || value == nullptr ||
      CFGetTypeID(value) != CFBooleanGetTypeID()) {
    if (value != nullptr) {
      CFRelease(value);
    }
    return false;
  }
  *using_hardware = CFBooleanGetValue(static_cast<CFBooleanRef>(value));
  CFRelease(value);
  return true;
}

// Constrained profiles the Apple SOFTWARE encoder rejects, and the plain
// profile that is spec-equivalent for our purposes.
//
// Measured on macOS 12.7.6 (Intel): the software H.264 encoder returns
// kVTParameterErr (-12902) for ConstrainedBaseline_AutoLevel and
// ConstrainedHigh_AutoLevel while accepting Baseline/Main/High.
//
// Falling back is only sound because the emitted bitstream was INSPECTED, not
// assumed. Encoding a real 640x480 frame with Baseline_AutoLevel on that host
// produced an SPS of profile_idc=66, profile_iop=0xe0 (constraint_set0=1,
// constraint_set1=1, constraint_set2=1), level_idc=30, i.e.
// profile-level-id 42e01e. profile_idc 66 with constraint_set1 set IS
// Constrained Baseline, so the stream remains compatible with the negotiated
// 42e01f offer; only the level differs, and 3.0 is within the advertised 3.1.
// ConstrainedBaseline is the ONLY constrained profile ProfileLevel() can
// produce, so it is the only one mapped here. A ConstrainedHigh branch would be
// unreachable surface that no test could exercise and no measurement covers.
CFStringRef PlainProfileForRejectedConstrained(CFStringRef requested) {
  if (requested == kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel) {
    return kVTProfileLevel_H264_Baseline_AutoLevel;
  }
  return nullptr;
}

bool ApplyBitrateProperties(VTCompressionSessionRef session,
                            std::uint32_t bitrate_bps,
                            VideoToolboxEncoderError* error) {
  CFNumberRef bitrate = Number(bitrate_bps);
  const std::uint64_t bytes_per_second =
      std::max<std::uint64_t>(1, bitrate_bps / 8);
  CFNumberRef data_limit = Number(bytes_per_second);
  const double one_second_value = 1.0;
  CFNumberRef one_second = CFNumberCreate(
      kCFAllocatorDefault, kCFNumberDoubleType, &one_second_value);
  const void* data_rate_values[] = {data_limit, one_second};
  CFArrayRef data_rate_limits = CFArrayCreate(
      kCFAllocatorDefault, data_rate_values, 2, &kCFTypeArrayCallBacks);

  const bool avg_ok = SetProperty(
      session, kVTCompressionPropertyKey_AverageBitRate, bitrate, error);
  bool limits_ok = false;
  if (avg_ok) {
    if (g_fail_data_rate_limits_for_test) {
      if (error != nullptr) {
        *error = {VideoToolboxEncoderErrorCode::kEncoderPropertyRejected,
                  "VTSessionSetProperty forced failure for DataRateLimits"};
      }
    } else {
      limits_ok = SetProperty(session, kVTCompressionPropertyKey_DataRateLimits,
                              data_rate_limits, error);
    }
  }

  CFRelease(bitrate);
  CFRelease(data_limit);
  CFRelease(one_second);
  CFRelease(data_rate_limits);
  return avg_ok && limits_ok;
}

bool ConfigureLowLatencyProperties(
    VTCompressionSessionRef session,
    const common::EncoderConfiguration& configuration,
    VideoToolboxEncoderKind kind,
    VideoToolboxEncoderError* error) {
  if (!SetProperty(session, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue,
                   error) ||
      !SetProperty(session, kVTCompressionPropertyKey_AllowFrameReordering,
                   kCFBooleanFalse, error)) {
    return false;
  }
  // RealTime and AllowFrameReordering=false rule out B-frame reordering delay,
  // but neither one bounds a SEPARATE VideoToolbox behavior: a hardware
  // encoder is otherwise free to hold onto a short internal pipeline of
  // pending frames -- multiple frames of real, user-visible latency, on top
  // of whatever the reordering setting already prevents -- to keep its
  // internal throughput up. 0 tells it to encode and emit every frame before
  // accepting the next one, matching the single-frame-at-a-time pipeline
  // this adapter already runs end to end (Encode() is synchronous; the
  // shared limits.max_pending_frames backpressure is 2). Best-effort: some
  // encoder/OS combination that does not support the property must not turn
  // a latency tweak into "no video at all" by failing session creation.
  {
    const std::int32_t max_frame_delay_count_value = 0;
    CFNumberRef max_frame_delay_count = CFNumberCreate(
        kCFAllocatorDefault, kCFNumberSInt32Type, &max_frame_delay_count_value);
    VTSessionSetProperty(session, kVTCompressionPropertyKey_MaxFrameDelayCount,
                         max_frame_delay_count);
    CFRelease(max_frame_delay_count);
  }

  CFStringRef profile_level = ProfileLevel(configuration.profile);
  if (profile_level == nullptr) {
    return false;
  }
  const OSStatus profile_status = VTSessionSetProperty(
      session, kVTCompressionPropertyKey_ProfileLevel, profile_level);
  if (profile_status != noErr) {
    // Retry is gated on ALL THREE of: the software kind, an exact constrained
    // mapping, and the exact measured status kVTParameterErr (-12902). Hardware
    // keeps the exact requested profile, and any other status fails closed --
    // an unexpected failure must not be laundered into a different profile.
    CFStringRef plain =
        (kind == VideoToolboxEncoderKind::kQualifiedAppleSoftware &&
         profile_status == kVTParameterErr)
            ? PlainProfileForRejectedConstrained(profile_level)
            : nullptr;
    if (plain == nullptr ||
        !SetProperty(session, kVTCompressionPropertyKey_ProfileLevel, plain,
                     error)) {
      if (error != nullptr) {
        *error = {VideoToolboxEncoderErrorCode::kInvalidConfiguration,
                  "VideoToolbox rejected the requested H.264 profile level"};
      }
      return false;
    }
  }

  CFNumberRef frame_rate = Number(configuration.frame_rate);
  const std::uint32_t keyframe_interval =
      std::min<std::uint32_t>(configuration.frame_rate * 2, 240);
  CFNumberRef keyframe_count = Number(keyframe_interval);
  const double keyframe_seconds_value = 2.0;
  CFNumberRef keyframe_seconds = CFNumberCreate(
      kCFAllocatorDefault, kCFNumberDoubleType, &keyframe_seconds_value);

  const bool ok =
      SetProperty(session, kVTCompressionPropertyKey_ExpectedFrameRate,
                  frame_rate, error) &&
      ApplyBitrateProperties(session, configuration.bitrate_bps, error) &&
      SetProperty(session, kVTCompressionPropertyKey_MaxKeyFrameInterval,
                  keyframe_count, error) &&
      SetProperty(session,
                  kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration,
                  keyframe_seconds, error);

  CFRelease(frame_rate);
  CFRelease(keyframe_count);
  CFRelease(keyframe_seconds);
  return ok;
}

class ScopedPixelBuffer {
 public:
  ScopedPixelBuffer() = default;
  ~ScopedPixelBuffer() {
    if (value_ != nullptr) {
      CVPixelBufferRelease(value_);
    }
  }

  ScopedPixelBuffer(const ScopedPixelBuffer&) = delete;
  ScopedPixelBuffer& operator=(const ScopedPixelBuffer&) = delete;

  CVPixelBufferRef* out() { return &value_; }
  [[nodiscard]] CVPixelBufferRef get() const { return value_; }

 private:
  CVPixelBufferRef value_ = nullptr;
};

class ScopedPixelTransferSession {
 public:
  ~ScopedPixelTransferSession() {
    if (value_ != nullptr) {
      VTPixelTransferSessionInvalidate(value_);
      CFRelease(value_);
    }
  }

  VTPixelTransferSessionRef* out() { return &value_; }
  [[nodiscard]] VTPixelTransferSessionRef get() const { return value_; }
  [[nodiscard]] VTPixelTransferSessionRef release() noexcept {
    VTPixelTransferSessionRef detached = value_;
    value_ = nullptr;
    return detached;
  }

 private:
  VTPixelTransferSessionRef value_ = nullptr;
};

class ScopedNativeHandlePin {
 public:
  ScopedNativeHandlePin() noexcept = default;
  explicit ScopedNativeHandlePin(
      std::shared_ptr<const common::FrameStorage> storage) noexcept
      : storage_(std::move(storage)) {
    if (storage_ &&
        storage_->native_handle_tag() ==
            common::FrameStorage::kNativeHandleTagCoreVideoPixelBuffer) {
      handle_ = storage_->AcquireNativeHandle();
      if (handle_ == nullptr) {
        storage_.reset();
      }
    } else {
      storage_.reset();
    }
  }
  ~ScopedNativeHandlePin() { Reset(); }

  ScopedNativeHandlePin(const ScopedNativeHandlePin&) = delete;
  ScopedNativeHandlePin& operator=(const ScopedNativeHandlePin&) = delete;

  ScopedNativeHandlePin(ScopedNativeHandlePin&& other) noexcept
      : storage_(std::move(other.storage_)),
        handle_(std::exchange(other.handle_, nullptr)) {}

  ScopedNativeHandlePin& operator=(ScopedNativeHandlePin&& other) noexcept {
    if (this != &other) {
      Reset();
      storage_ = std::move(other.storage_);
      handle_ = std::exchange(other.handle_, nullptr);
    }
    return *this;
  }

  [[nodiscard]] CVPixelBufferRef get() const noexcept {
    return static_cast<CVPixelBufferRef>(const_cast<void*>(handle_));
  }

  void Reset() noexcept {
    if (handle_ != nullptr && storage_) {
      storage_->ReleaseNativeHandle(handle_);
    }
    handle_ = nullptr;
    storage_.reset();
  }

 private:
  std::shared_ptr<const common::FrameStorage> storage_;
  const void* handle_ = nullptr;
};

// Shared with the compression session's own sourceImageBufferAttributes
// (CreateCompressionSession below), so VTCompressionSessionGetPixelBufferPool
// vends buffers in the exact same format this function would otherwise
// allocate by hand -- the fast Encode() path can fill and post one of the
// session's own pooled buffers instead of asking CoreVideo for a brand new
// IOSurface on every single frame.
NSDictionary* BgraPixelBufferAttributes(common::PixelSize size) {
  return @{
    (__bridge NSString*)kCVPixelBufferPixelFormatTypeKey :
        @(kCVPixelFormatType_32BGRA),
    (__bridge NSString*)kCVPixelBufferWidthKey : @(size.width),
    (__bridge NSString*)kCVPixelBufferHeightKey : @(size.height),
    (__bridge NSString*)kCVPixelBufferIOSurfacePropertiesKey : @{},
    (__bridge NSString*)kCVPixelBufferMetalCompatibilityKey : @YES,
  };
}

bool CreateBgraPixelBuffer(common::PixelSize size,
                           ScopedPixelBuffer* output,
                           VideoToolboxEncoderError* error) {
  NSDictionary* attributes = BgraPixelBufferAttributes(size);
  const CVReturn result = CVPixelBufferCreate(
      kCFAllocatorDefault, size.width, size.height, kCVPixelFormatType_32BGRA,
      (__bridge CFDictionaryRef)attributes, output->out());
  if (result == kCVReturnSuccess && output->get() != nullptr) {
    return true;
  }
  if (error != nullptr) {
    *error = {
        VideoToolboxEncoderErrorCode::kPixelBufferAllocationFailed,
        "CVPixelBufferCreate failed with status " + std::to_string(result)};
  }
  return false;
}

bool CopyBgraRows(const common::CapturedFrame& frame,
                  CVPixelBufferRef destination,
                  std::uint64_t* copied_bytes,
                  VideoToolboxEncoderError* error) {
  if (destination == nullptr) {
    if (error != nullptr) {
      *error = {VideoToolboxEncoderErrorCode::kPixelBufferAllocationFailed,
                "VideoToolbox input pixel buffer is missing"};
    }
    return false;
  }
  if (CVPixelBufferLockBaseAddress(destination, 0) != kCVReturnSuccess) {
    if (error != nullptr) {
      *error = {VideoToolboxEncoderErrorCode::kPixelBufferAllocationFailed,
                "unable to lock VideoToolbox input pixel buffer"};
    }
    return false;
  }
  auto unlock = [&] { CVPixelBufferUnlockBaseAddress(destination, 0); };
  auto* destination_bytes =
      static_cast<std::byte*>(CVPixelBufferGetBaseAddress(destination));
  const std::size_t destination_row_bytes =
      CVPixelBufferGetBytesPerRow(destination);
  const bool copied = video_toolbox_detail::CopyBgraFrameRows(
      frame, destination_bytes, destination_row_bytes,
      CVPixelBufferGetDataSize(destination), copied_bytes, error);
  unlock();
  return copied;
}

void ApplyColorPrimaries(common::ColorPrimaries primaries,
                         CVPixelBufferRef pixel_buffer) {
  CFStringRef value = nullptr;
  switch (primaries) {
    case common::ColorPrimaries::kUnspecified:
      return;
    case common::ColorPrimaries::kBt709:
      value = kCVImageBufferColorPrimaries_ITU_R_709_2;
      break;
    case common::ColorPrimaries::kDisplayP3:
      value = kCVImageBufferColorPrimaries_P3_D65;
      break;
  }
  CVBufferSetAttachment(pixel_buffer, kCVImageBufferColorPrimariesKey, value,
                        kCVAttachmentMode_ShouldPropagate);
}

// Read-only check so shared zero-copy pixel buffers are never mutated in place
// across concurrent readers/encoders.
bool ColorPrimariesMatchBuffer(common::ColorPrimaries primaries,
                               CVPixelBufferRef pixel_buffer) {
  CFStringRef expected = nullptr;
  switch (primaries) {
    case common::ColorPrimaries::kUnspecified:
      return true;
    case common::ColorPrimaries::kBt709:
      expected = kCVImageBufferColorPrimaries_ITU_R_709_2;
      break;
    case common::ColorPrimaries::kDisplayP3:
      expected = kCVImageBufferColorPrimaries_P3_D65;
      break;
  }
  CFTypeRef existing = CVBufferCopyAttachment(
      pixel_buffer, kCVImageBufferColorPrimariesKey, nullptr);
  if (existing == nullptr) {
    return false;
  }
  const bool matches = CFGetTypeID(existing) == CFStringGetTypeID() &&
                       CFEqual(existing, expected);
  CFRelease(existing);
  return matches;
}

bool IsEligibleZeroCopyPixelBuffer(const common::CapturedFrame& frame,
                                  CVPixelBufferRef pixel_buffer,
                                  bool scaling) {
  if (pixel_buffer == nullptr || !frame.storage ||
      frame.storage->native_handle_tag() !=
          common::FrameStorage::kNativeHandleTagCoreVideoPixelBuffer) {
    return false;
  }
  if (CVPixelBufferGetIOSurface(pixel_buffer) == nullptr ||
      CVPixelBufferIsPlanar(pixel_buffer) ||
      CVPixelBufferGetPixelFormatType(pixel_buffer) !=
          kCVPixelFormatType_32BGRA) {
    return false;
  }
  if (CVPixelBufferGetWidth(pixel_buffer) != frame.encoded_pixels.width ||
      CVPixelBufferGetHeight(pixel_buffer) != frame.encoded_pixels.height ||
      CVPixelBufferGetBytesPerRow(pixel_buffer) != frame.row_bytes) {
    return false;
  }
  if (!scaling &&
      !ColorPrimariesMatchBuffer(frame.color_primaries, pixel_buffer)) {
    return false;
  }
  return true;
}

bool AppendAnnexBNal(const std::uint8_t* bytes,
                     std::size_t size,
                     std::size_t limit,
                     std::vector<std::byte>* output) {
  if (bytes == nullptr || size == 0 || limit < kAnnexBStartCode.size() ||
      output->size() > limit ||
      kAnnexBStartCode.size() > limit - output->size() ||
      size > limit - output->size() - kAnnexBStartCode.size()) {
    return false;
  }
  output->insert(output->end(), kAnnexBStartCode.begin(),
                 kAnnexBStartCode.end());
  output->insert(output->end(), reinterpret_cast<const std::byte*>(bytes),
                 reinterpret_cast<const std::byte*>(bytes + size));
  return true;
}

bool IsKeyframe(CMSampleBufferRef sample_buffer) {
  CFArrayRef attachments =
      CMSampleBufferGetSampleAttachmentsArray(sample_buffer, false);
  if (attachments == nullptr || CFArrayGetCount(attachments) == 0) {
    return false;
  }
  CFDictionaryRef dictionary =
      static_cast<CFDictionaryRef>(CFArrayGetValueAtIndex(attachments, 0));
  CFTypeRef not_sync =
      CFDictionaryGetValue(dictionary, kCMSampleAttachmentKey_NotSync);
  return not_sync == nullptr || !CFEqual(not_sync, kCFBooleanTrue);
}

bool CopyBlockBuffer(CMBlockBufferRef block,
                     std::size_t limit,
                     std::vector<std::uint8_t>* bytes) {
  const std::size_t length = CMBlockBufferGetDataLength(block);
  if (length == 0 || length > limit) {
    return false;
  }
  bytes->resize(length);
  return CMBlockBufferCopyDataBytes(block, 0, length, bytes->data()) ==
         kCMBlockBufferNoErr;
}

std::optional<common::H264AccessUnit> ConvertAvccToAnnexB(
    CMSampleBufferRef sample_buffer,
    std::int64_t presentation_time_us,
    common::H264Profile profile,
    std::size_t max_bytes,
    VideoToolboxEncoderError* error) {
  if (sample_buffer == nullptr || !CMSampleBufferDataIsReady(sample_buffer)) {
    if (error != nullptr) {
      *error = {VideoToolboxEncoderErrorCode::kMalformedAccessUnit,
                "VideoToolbox returned an unreadable sample buffer"};
    }
    return std::nullopt;
  }

  common::H264AccessUnit output{
      .bytes = {},
      .presentation_time_us = presentation_time_us,
      .profile = profile,
      .keyframe = IsKeyframe(sample_buffer),
  };
  std::vector<std::vector<std::byte>> parameter_sets;

  CMFormatDescriptionRef format =
      CMSampleBufferGetFormatDescription(sample_buffer);
  int nal_length_bytes_value = 0;
  if (format == nullptr) {
    if (error != nullptr) {
      *error = {VideoToolboxEncoderErrorCode::kMalformedAccessUnit,
                "VideoToolbox sample has no H.264 format description"};
    }
    return std::nullopt;
  }

  if (output.keyframe) {
    const std::uint8_t* parameter_set = nullptr;
    std::size_t parameter_set_size = 0;
    std::size_t parameter_set_count = 0;
    OSStatus status = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
        format, 0, &parameter_set, &parameter_set_size, &parameter_set_count,
        &nal_length_bytes_value);
    if (status != noErr || parameter_set_count == 0) {
      if (error != nullptr) {
        *error = {VideoToolboxEncoderErrorCode::kMalformedAccessUnit,
                  StatusMessage("H.264 parameter-set query", status)};
      }
      return std::nullopt;
    }
    for (std::size_t index = 0; index < parameter_set_count; ++index) {
      status = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
          format, index, &parameter_set, &parameter_set_size, nullptr,
          &nal_length_bytes_value);
      if (status != noErr || parameter_set == nullptr ||
          parameter_set_size == 0 || parameter_set_size > max_bytes) {
        if (error != nullptr) {
          *error = {VideoToolboxEncoderErrorCode::kAccessUnitTooLarge,
                    "H.264 parameter sets exceed the bounded Annex-B output"};
        }
        return std::nullopt;
      }
      parameter_sets.emplace_back(
          reinterpret_cast<const std::byte*>(parameter_set),
          reinterpret_cast<const std::byte*>(parameter_set +
                                             parameter_set_size));
    }
  } else {
    const std::uint8_t* ignored = nullptr;
    std::size_t ignored_size = 0;
    std::size_t ignored_count = 0;
    const OSStatus status = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
        format, 0, &ignored, &ignored_size, &ignored_count,
        &nal_length_bytes_value);
    if (status != noErr) {
      if (error != nullptr) {
        *error = {VideoToolboxEncoderErrorCode::kMalformedAccessUnit,
                  StatusMessage("H.264 NAL length query", status)};
      }
      return std::nullopt;
    }
  }
  if (nal_length_bytes_value <= 0 || nal_length_bytes_value > 4) {
    if (error != nullptr) {
      *error = {VideoToolboxEncoderErrorCode::kMalformedAccessUnit,
                "VideoToolbox returned an invalid AVCC NAL length width"};
    }
    return std::nullopt;
  }
  const std::size_t nal_length_bytes =
      static_cast<std::size_t>(nal_length_bytes_value);

  CMBlockBufferRef block = CMSampleBufferGetDataBuffer(sample_buffer);
  std::vector<std::uint8_t> avcc;
  if (block == nullptr || !CopyBlockBuffer(block, max_bytes, &avcc)) {
    if (error != nullptr) {
      *error = {VideoToolboxEncoderErrorCode::kAccessUnitTooLarge,
                "VideoToolbox AVCC payload is empty or exceeds its bound"};
    }
    return std::nullopt;
  }

  const auto avcc_bytes = std::span<const std::byte>(
      reinterpret_cast<const std::byte*>(avcc.data()), avcc.size());
  if (!video_toolbox_detail::ConvertAvccPayloadToAnnexB(
          parameter_sets, avcc_bytes, nal_length_bytes, max_bytes,
          &output.bytes, error)) {
    return std::nullopt;
  }

  if (!output.IsValid()) {
    if (error != nullptr) {
      *error = {VideoToolboxEncoderErrorCode::kMalformedAccessUnit,
                "VideoToolbox produced an empty H.264 access unit"};
    }
    return std::nullopt;
  }
  return output;
}

struct FrameContext {
  std::uint64_t submission_id = 0;
  std::int64_t presentation_time_us = 0;
  common::H264Profile profile = common::H264Profile::kConstrainedBaseline;
  std::size_t max_access_unit_bytes = 0;
  bool from_zero_copy = false;
  ScopedNativeHandlePin native_pin;
  VideoToolboxBackendOutputSink output_sink;
  VideoToolboxBackendErrorSink error_sink;
};

void CompressionOutput(void*,
                       void* source_frame_ref_con,
                       OSStatus status,
                       VTEncodeInfoFlags,
                       CMSampleBufferRef sample_buffer) {
  std::unique_ptr<FrameContext> context(
      static_cast<FrameContext*>(source_frame_ref_con));
  if (!context) {
    return;
  }
  OSStatus effective_status = status;
  if (context->from_zero_copy) {
    std::shared_ptr<ZeroCopyCallbackGateControl> gate;
    {
      std::lock_guard lock(ZeroCopyCallbackGateMutex());
      gate = ActiveZeroCopyCallbackGateSlot();
    }
    if (gate) {
      if (gate->fail_callback) {
        effective_status = kVTVideoEncoderMalfunctionErr;
      }
      std::unique_lock lock(gate->mutex);
      gate->entered = true;
      gate->cv.notify_all();
      gate->cv.wait(lock, [&]() { return gate->released; });
    }
  }
  // Release any async zero-copy pixel buffer pin before invoking sinks or
  // handling errors so CPU readers never wait on downstream delivery.
  context->native_pin.Reset();
  if (effective_status != noErr) {
    context->error_sink(
        context->submission_id,
        {VideoToolboxEncoderErrorCode::kEncodeFailed,
         StatusMessage("VideoToolbox encode callback", effective_status)});
    return;
  }
  VideoToolboxEncoderError error;
  auto access_unit = ConvertAvccToAnnexB(
      sample_buffer, context->presentation_time_us, context->profile,
      context->max_access_unit_bytes, &error);
  if (!access_unit.has_value()) {
    context->error_sink(context->submission_id, std::move(error));
    return;
  }
  context->output_sink(context->submission_id, std::move(*access_unit));
}

VTCompressionSessionRef CreateCompressionSession(
    const common::EncoderConfiguration& configuration,
    VideoToolboxEncoderKind kind,
    VideoToolboxEncoderError* error) {
  NSDictionary* encoder_specification = nil;
  switch (kind) {
    case VideoToolboxEncoderKind::kHardware:
      encoder_specification = @{
        (__bridge NSString*)
        kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder :
            @YES,
        (__bridge NSString*)
        kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder :
            @YES,
      };
      break;
    case VideoToolboxEncoderKind::kQualifiedAppleSoftware:
      encoder_specification = @{
        (__bridge NSString*)
        kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder :
            @NO,
      };
      break;
    case VideoToolboxEncoderKind::kNone:
      if (error != nullptr) {
        *error = {VideoToolboxEncoderErrorCode::kInvalidConfiguration,
                  "encoder kind must be hardware or qualified Apple software"};
      }
      return nullptr;
  }

  // Declaring the exact source format up front, rather than leaving it null,
  // is what makes VTCompressionSessionGetPixelBufferPool() usable later: it
  // guarantees the session's own pool vends BGRA/IOSurface buffers matching
  // BgraPixelBufferAttributes exactly, instead of some other format VT might
  // otherwise have picked on its own for this codec/hardware combination.
  NSDictionary* source_attributes =
      BgraPixelBufferAttributes(configuration.encoded_pixels);
  VTCompressionSessionRef session = nullptr;
  const OSStatus status = VTCompressionSessionCreate(
      kCFAllocatorDefault, configuration.encoded_pixels.width,
      configuration.encoded_pixels.height, kCMVideoCodecType_H264,
      (__bridge CFDictionaryRef)encoder_specification,
      (__bridge CFDictionaryRef)source_attributes, nullptr, CompressionOutput,
      nullptr, &session);
  if (status != noErr || session == nullptr) {
    if (error != nullptr) {
      *error = {VideoToolboxEncoderErrorCode::kEncoderCreationFailed,
                StatusMessage("VTCompressionSessionCreate", status)};
    }
    return nullptr;
  }

  bool using_hardware = false;
  if (!UsingHardwareEncoder(session, &using_hardware) ||
      (kind == VideoToolboxEncoderKind::kHardware && !using_hardware) ||
      (kind == VideoToolboxEncoderKind::kQualifiedAppleSoftware &&
       using_hardware)) {
    VTCompressionSessionInvalidate(session);
    CFRelease(session);
    if (error != nullptr) {
      *error = {
          kind == VideoToolboxEncoderKind::kHardware
              ? VideoToolboxEncoderErrorCode::kHardwareUnavailable
              : VideoToolboxEncoderErrorCode::kSoftwareFallbackUnqualified,
          "VideoToolbox did not create the requested encoder kind"};
    }
    return nullptr;
  }

  if (!ConfigureLowLatencyProperties(session, configuration, kind, error)) {
    VTCompressionSessionInvalidate(session);
    CFRelease(session);
    return nullptr;
  }
  const OSStatus prepare = VTCompressionSessionPrepareToEncodeFrames(session);
  if (prepare != noErr) {
    VTCompressionSessionInvalidate(session);
    CFRelease(session);
    if (error != nullptr) {
      *error = {
          VideoToolboxEncoderErrorCode::kEncoderCreationFailed,
          StatusMessage("VTCompressionSessionPrepareToEncodeFrames", prepare)};
    }
    return nullptr;
  }
  return session;
}

class AppleVideoToolboxEncoderBackend final
    : public VideoToolboxEncoderBackend {
 public:
  ~AppleVideoToolboxEncoderBackend() override { Stop(); }

  bool HardwareEncoderAvailable() noexcept override {
    common::EncoderConfiguration probe{
        {64, 64}, 5, 350'000, common::H264Profile::kConstrainedBaseline};
    VideoToolboxEncoderError error;
    VTCompressionSessionRef session = CreateCompressionSession(
        probe, VideoToolboxEncoderKind::kHardware, &error);
    if (session == nullptr) {
      return false;
    }
    VTCompressionSessionInvalidate(session);
    CFRelease(session);
    return true;
  }

  bool AppleSoftwareEncoderAvailable() noexcept override {
    common::EncoderConfiguration probe{
        {64, 64}, 5, 350'000, common::H264Profile::kConstrainedBaseline};
    VideoToolboxEncoderError error;
    VTCompressionSessionRef session = CreateCompressionSession(
        probe, VideoToolboxEncoderKind::kQualifiedAppleSoftware, &error);
    if (session == nullptr) {
      return false;
    }
    VTCompressionSessionInvalidate(session);
    CFRelease(session);
    return true;
  }

  bool Configure(const common::EncoderConfiguration& configuration,
                 VideoToolboxEncoderKind kind,
                 VideoToolboxBackendOutputSink output_sink,
                 VideoToolboxBackendErrorSink error_sink,
                 const VideoToolboxEncoderLimits& limits,
                 VideoToolboxEncoderError* error) override {
    Stop();
    if (!output_sink || !error_sink ||
        !IsValidConfiguration(configuration, limits)) {
      if (error != nullptr) {
        *error = {VideoToolboxEncoderErrorCode::kInvalidConfiguration,
                  "invalid VideoToolbox backend configuration"};
      }
      return false;
    }
    VTCompressionSessionRef session =
        CreateCompressionSession(configuration, kind, error);
    if (session == nullptr) {
      return false;
    }
    std::lock_guard lock(mutex_);
    session_ = session;
    zero_copy_disabled_for_session_ = false;
    rate_properties_in_sync_ = true;
    configuration_ = configuration;
    limits_ = limits;
    output_sink_ = std::move(output_sink);
    error_sink_ = std::move(error_sink);
    return true;
  }

  bool Encode(std::uint64_t submission_id,
              const common::CapturedFrame& frame,
              bool request_keyframe,
              VideoToolboxEncoderError* error) override {
    return EncodeWithPath(submission_id, frame, request_keyframe, nullptr,
                          error);
  }

  bool EncodeWithPath(std::uint64_t submission_id,
                      const common::CapturedFrame& frame,
                      bool request_keyframe,
                      bool* used_zero_copy,
                      VideoToolboxEncoderError* error) override {
    if (used_zero_copy != nullptr) {
      *used_zero_copy = false;
    }
    std::lock_guard lock(mutex_);
    if (session_ == nullptr || !frame.IsValid() ||
        frame.pixel_format != common::PixelFormat::kBgra8888) {
      if (error != nullptr) {
        *error = {VideoToolboxEncoderErrorCode::kUnsupportedFrame,
                  "VideoToolbox encode requires a configured BGRA8888 frame"};
      }
      return false;
    }
    const std::uint64_t input_extent =
        static_cast<std::uint64_t>(frame.row_bytes) *
        frame.encoded_pixels.height;
    const bool scaling =
        frame.encoded_pixels.width != configuration_.encoded_pixels.width ||
        frame.encoded_pixels.height != configuration_.encoded_pixels.height;
    if (input_extent > limits_.max_input_bytes) {
      if (error != nullptr) {
        *error = {
            VideoToolboxEncoderErrorCode::kCopyLimitExceeded,
            "captured frame exceeds the bounded VideoToolbox copy budget"};
      }
      return false;
    }

    // Zero-copy passthrough when the frame holds an unlocked IOSurface-backed
    // CVPixelBuffer matching the frame geometry and format. If VideoToolbox or
    // VTPixelTransfer rejects the external buffer (for instance on legacy GPU
    // or Apple software encoder paths), fall back seamlessly on the SAME frame
    // to CopyBgraRows and disable passthrough for the remainder of the session.
    if (!zero_copy_disabled_for_session_ &&
        TryEncodeZeroCopy(submission_id, frame, request_keyframe, scaling)) {
      if (used_zero_copy != nullptr) {
        *used_zero_copy = true;
      }
      return true;
    }

    return EncodeViaCopyStaging(submission_id, frame, request_keyframe, scaling,
                                error);
  }

  bool UpdateBitrate(std::uint32_t bitrate_bps,
                     VideoToolboxEncoderError* error) override {
    std::lock_guard lock(mutex_);
    if (session_ == nullptr) {
      if (error != nullptr) {
        *error = {VideoToolboxEncoderErrorCode::kStopped,
                  "VideoToolbox session is not configured"};
      }
      return false;
    }
    if (rate_properties_in_sync_ && configuration_.bitrate_bps == bitrate_bps) {
      return true;
    }
    const std::uint32_t previous_bitrate_bps = configuration_.bitrate_bps;
    if (!ApplyBitrateProperties(session_, bitrate_bps, error)) {
      rate_properties_in_sync_ = false;
      // Restore AverageBitRate when DataRateLimits fails so live rate doesn't
      // drift while rate_properties_in_sync_ ensures future calls rewrite both.
      CFNumberRef restore = Number(previous_bitrate_bps);
      (void)VTSessionSetProperty(
          session_, kVTCompressionPropertyKey_AverageBitRate, restore);
      CFRelease(restore);
      return false;
    }
    configuration_.bitrate_bps = bitrate_bps;
    rate_properties_in_sync_ = true;
    return true;
  }

  void Stop() noexcept override {
    VTCompressionSessionRef session = nullptr;
    VTPixelTransferSessionRef transfer = nullptr;
    {
      std::lock_guard lock(mutex_);
      session = session_;
      session_ = nullptr;
      transfer = transfer_session_;
      transfer_session_ = nullptr;
      zero_copy_disabled_for_session_ = false;
      rate_properties_in_sync_ = false;
      output_sink_ = {};
      error_sink_ = {};
    }
    if (session != nullptr) {
      (void)VTCompressionSessionCompleteFrames(session, kCMTimeInvalid);
      VTCompressionSessionInvalidate(session);
      CFRelease(session);
    }
    if (transfer != nullptr) {
      VTPixelTransferSessionInvalidate(transfer);
      CFRelease(transfer);
    }
  }

 private:
  bool SubmitToCompressionSession(std::uint64_t submission_id,
                                  const common::CapturedFrame& frame,
                                  CVPixelBufferRef input,
                                  bool request_keyframe,
                                  bool from_zero_copy,
                                  ScopedNativeHandlePin native_pin,
                                  VideoToolboxEncoderError* error) {
    auto context = std::make_unique<FrameContext>(FrameContext{
        .submission_id = submission_id,
        .presentation_time_us = frame.capture_time_us,
        .profile = configuration_.profile,
        .max_access_unit_bytes = limits_.max_access_unit_bytes,
        .from_zero_copy = from_zero_copy,
        .native_pin = std::move(native_pin),
        .output_sink = output_sink_,
        .error_sink = error_sink_,
    });
    CFDictionaryRef frame_properties = nullptr;
    NSDictionary* keyframe_properties = request_keyframe ? @{
      (__bridge NSString*)kVTEncodeFrameOptionKey_ForceKeyFrame : @YES
    }
                                                         : nil;
    if (keyframe_properties != nil) {
      frame_properties = (__bridge CFDictionaryRef)keyframe_properties;
    }
    VTEncodeInfoFlags info_flags = 0;
    const CMTime presentation_time =
        CMTimeMake(frame.capture_time_us, 1'000'000);
    FrameContext* raw_context = context.release();
    const OSStatus status =
        (from_zero_copy &&
         g_zero_copy_failure_mode_for_test ==
             video_toolbox_detail::ZeroCopyFailureModeForTest::kEncodeSubmit)
            ? kVTVideoEncoderMalfunctionErr
            : VTCompressionSessionEncodeFrame(
                  session_, input, presentation_time, kCMTimeInvalid,
                  frame_properties, raw_context, &info_flags);
    if (status != noErr) {
      delete raw_context;
      if (error != nullptr) {
        *error = {VideoToolboxEncoderErrorCode::kEncodeFailed,
                  StatusMessage("VTCompressionSessionEncodeFrame", status)};
      }
      return false;
    }
    return true;
  }

  bool TryEncodeZeroCopy(std::uint64_t submission_id,
                         const common::CapturedFrame& frame,
                         bool request_keyframe,
                         bool scaling) {
    ScopedNativeHandlePin native_pin(frame.storage);
    CVPixelBufferRef zero_copy_source = native_pin.get();
    if (!IsEligibleZeroCopyPixelBuffer(frame, zero_copy_source, scaling)) {
      return false;
    }

    ScopedPixelBuffer scaled;
    CVPixelBufferRef input = zero_copy_source;
    if (scaling) {
      if (!VendOrCreateScaledBuffer(&scaled, /*already_copied_bytes=*/0,
                                    nullptr) ||
          !EnsurePixelTransferSession(nullptr)) {
        zero_copy_disabled_for_session_ = true;
        return false;
      }
      const OSStatus transfer_status =
          g_zero_copy_failure_mode_for_test ==
                  video_toolbox_detail::ZeroCopyFailureModeForTest::
                      kPixelTransfer
              ? kVTPixelTransferNotSupportedErr
              : VTPixelTransferSessionTransferImage(
                    transfer_session_, zero_copy_source, scaled.get());
      if (transfer_status != noErr) {
        zero_copy_disabled_for_session_ = true;
        return false;
      }
      // Scaled frames are already copied GPU-to-GPU into VT's scaled buffer,
      // so the capture IOSurface pin can be released immediately.
      native_pin.Reset();
      ApplyColorPrimaries(frame.color_primaries, scaled.get());
      input = scaled.get();
    }

    if (!SubmitToCompressionSession(submission_id, frame, input,
                                    request_keyframe, /*from_zero_copy=*/true,
                                    std::move(native_pin), nullptr)) {
      zero_copy_disabled_for_session_ = true;
      return false;
    }
    return true;
  }

  bool EncodeViaCopyStaging(std::uint64_t submission_id,
                            const common::CapturedFrame& frame,
                            bool request_keyframe,
                            bool scaling,
                            VideoToolboxEncoderError* error) {
    ScopedPixelBuffer source;
    bool vended_from_pool = false;
    if (!scaling) {
      if (CVPixelBufferPoolRef pool =
              VTCompressionSessionGetPixelBufferPool(session_)) {
        vended_from_pool = CVPixelBufferPoolCreatePixelBuffer(
                                kCFAllocatorDefault, pool, source.out()) ==
                                kCVReturnSuccess &&
                            source.get() != nullptr;
      }
    }
    if (!vended_from_pool &&
        !CreateBgraPixelBuffer(frame.encoded_pixels, &source, error)) {
      return false;
    }
    const std::uint64_t actual_copy_bytes =
        CVPixelBufferGetDataSize(source.get());
    if (actual_copy_bytes > limits_.max_copy_bytes_per_frame) {
      if (error != nullptr) {
        *error = {VideoToolboxEncoderErrorCode::kCopyLimitExceeded,
                  "source pixel buffer exceeds the bounded copy budget"};
      }
      return false;
    }
    if (!CopyBgraRows(frame, source.get(), nullptr, error)) {
      return false;
    }
    ApplyColorPrimaries(frame.color_primaries, source.get());

    ScopedPixelBuffer scaled;
    CVPixelBufferRef input = source.get();
    if (scaling) {
      if (!VendOrCreateScaledBuffer(&scaled, actual_copy_bytes, error) ||
          !EnsurePixelTransferSession(error)) {
        return false;
      }
      const OSStatus transfer_status = VTPixelTransferSessionTransferImage(
          transfer_session_, source.get(), scaled.get());
      if (transfer_status != noErr) {
        if (error != nullptr) {
          *error = {VideoToolboxEncoderErrorCode::kPixelTransferFailed,
                    StatusMessage("VTPixelTransferSessionTransferImage",
                                  transfer_status)};
        }
        return false;
      }
      input = scaled.get();
      ApplyColorPrimaries(frame.color_primaries, scaled.get());
    }

    return SubmitToCompressionSession(submission_id, frame, input,
                                      request_keyframe, /*from_zero_copy=*/false,
                                      ScopedNativeHandlePin{}, error);
  }

  bool VendOrCreateScaledBuffer(ScopedPixelBuffer* scaled,
                                std::uint64_t already_copied_bytes,
                                VideoToolboxEncoderError* error) {
    bool scaled_from_pool = false;
    if (CVPixelBufferPoolRef pool =
            VTCompressionSessionGetPixelBufferPool(session_)) {
      scaled_from_pool = CVPixelBufferPoolCreatePixelBuffer(
                              kCFAllocatorDefault, pool, scaled->out()) ==
                              kCVReturnSuccess &&
                          scaled->get() != nullptr;
    }
    if (!scaled_from_pool &&
        !CreateBgraPixelBuffer(configuration_.encoded_pixels, scaled, error)) {
      return false;
    }
    const std::uint64_t scaled_bytes = CVPixelBufferGetDataSize(scaled->get());
    if (already_copied_bytes > limits_.max_copy_bytes_per_frame ||
        scaled_bytes > limits_.max_copy_bytes_per_frame - already_copied_bytes) {
      if (error != nullptr) {
        *error = {VideoToolboxEncoderErrorCode::kCopyLimitExceeded,
                  "scaled pixel buffer exceeds the bounded copy budget"};
      }
      return false;
    }
    return true;
  }

  bool EnsurePixelTransferSession(VideoToolboxEncoderError* error) {
    if (transfer_session_ != nullptr) {
      return true;
    }
    ScopedPixelTransferSession transfer;
    const OSStatus create_transfer =
        VTPixelTransferSessionCreate(kCFAllocatorDefault, transfer.out());
    const OSStatus config_status =
        (create_transfer == noErr && transfer.get() != nullptr)
            ? VTSessionSetProperty(transfer.get(),
                                   kVTPixelTransferPropertyKey_ScalingMode,
                                   kVTScalingMode_Normal)
            : create_transfer;
    if (create_transfer != noErr || transfer.get() == nullptr ||
        config_status != noErr) {
      if (error != nullptr) {
        *error = {VideoToolboxEncoderErrorCode::kPixelTransferFailed,
                  StatusMessage("VTPixelTransferSessionCreate/configure",
                                config_status)};
      }
      return false;
    }
    transfer_session_ = transfer.release();
    return true;
  }

  mutable std::mutex mutex_;
  VTCompressionSessionRef session_ = nullptr;
  VTPixelTransferSessionRef transfer_session_ = nullptr;
  bool zero_copy_disabled_for_session_ = false;
  bool rate_properties_in_sync_ = false;
  common::EncoderConfiguration configuration_;
  VideoToolboxEncoderLimits limits_;
  VideoToolboxBackendOutputSink output_sink_;
  VideoToolboxBackendErrorSink error_sink_;
};

// The speed governor and its per-frame readable level. Shared (not owned) by the
// delivery state so the VideoToolbox callback thread can feed it without ever
// holding a pointer to the encoder.
struct SpeedControl {
  std::mutex mutex;
  imcodes::rd::EncodeSpeedGovernor governor;
  // Mirrors governor.level(): read on the capture thread for every frame.
  std::atomic<int> level{0};
  // Only samples taken under a ladder-chosen configuration describe the size
  // the governor is steering: the session's first configuration (the display's
  // native size, before any quality selection) is not one of them.
  std::atomic<bool> armed{false};

  void OnEncoded(double encode_ms) {
    if (!armed.load(std::memory_order_relaxed)) return;
    const auto now_ms =
        std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now().time_since_epoch())
            .count();
    std::lock_guard lock(mutex);
    governor.OnFrameEncoded(now_ms, encode_ms);
    level.store(governor.level(), std::memory_order_relaxed);
  }
};

struct DeliveryState {
  mutable std::mutex mutex;
  std::uint64_t generation = 0;
  bool accepting = false;
  bool force_next_keyframe = false;
  // Latency-first mode: a frame that arrives while one is in flight is simply
  // dropped (not counted as backlog pressure: with the capture running faster
  // than the encoder that is the intended steady state), and each frame's
  // submit-to-output time feeds the speed governor.
  bool latency_first = false;
  // Latency-first: how many frames the encoder has coded since its last
  // keyframe, and the one-per-static-run refresh decision built on it.
  std::uint32_t frames_since_key = 0;
  std::uint32_t bitrate_bps = 0;
  imcodes::rd::StaticRefreshPolicy refresh;
  std::shared_ptr<SpeedControl> speed;
  // The size the session was configured for. A frame of another size (the
  // capture is still switching) takes the slow resample path and says nothing
  // about how fast the encoder is, so it is not timed.
  common::PixelSize expected_pixels;
  std::unordered_map<std::uint64_t, std::chrono::steady_clock::time_point>
      submitted_at;
  std::uint32_t max_pending_frames = 0;
  std::size_t max_access_unit_bytes = 0;
  std::uint64_t next_submission_id = 1;
  std::set<std::uint64_t> pending;
  common::H264AccessUnitSink sink;
  VideoToolboxEncoderError last_error;
  VideoToolboxEncoderStatistics statistics;

  std::optional<std::pair<std::uint64_t, bool>> Begin(
      const common::CapturedFrame& frame,
      bool request_keyframe) {
    std::lock_guard lock(mutex);
    if (!accepting || !frame.IsValid() ||
        frame.pixel_format != common::PixelFormat::kBgra8888) {
      ++statistics.rejected_invalid_frames;
      last_error = {
          VideoToolboxEncoderErrorCode::kUnsupportedFrame,
          "encoder rejected an invalid or unsupported captured frame"};
      return std::nullopt;
    }
    if (pending.size() >= max_pending_frames) {
      if (latency_first) {
        // The intended steady state (see dropped_by_design_frames): not a
        // fault, and not backlog pressure.
        ++statistics.dropped_by_design_frames;
        return std::nullopt;
      }
      ++statistics.dropped_backpressure_frames;
      // Rises twice as fast as it decays: a genuinely struggling encoder
      // that drops most frames climbs quickly, while a handful of isolated
      // blips among mostly-successful submissions decays back to 0 rather
      // than lingering as a false "still behind" signal.
      statistics.backlog_pressure = std::min(
          statistics.backlog_pressure + 2, kMaxTrackedBacklogPressure);
      return std::nullopt;
    }
    const std::uint64_t id = next_submission_id++;
    pending.insert(id);
    if (latency_first && frame.encoded_pixels.width == expected_pixels.width &&
        frame.encoded_pixels.height == expected_pixels.height) {
      submitted_at[id] = std::chrono::steady_clock::now();
    }
    statistics.pending_frames = static_cast<std::uint32_t>(pending.size());
    if (statistics.backlog_pressure > 0) --statistics.backlog_pressure;
    bool refresh_now = false;
    if (latency_first) {
      const auto now_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                              std::chrono::steady_clock::now().time_since_epoch())
                              .count();
      refresh_now = refresh.OnFrame(frame.repeated_unchanged, frames_since_key,
                                    bitrate_bps, now_ms);
      if (refresh_now) ++statistics.refresh_keyframes;
    }
    const bool force = request_keyframe || force_next_keyframe || refresh_now;
    force_next_keyframe = false;
    return std::pair{id, force};
  }

  std::uint32_t BacklogPressure() const {
    std::lock_guard lock(mutex);
    return statistics.backlog_pressure;
  }

  void Reject(std::uint64_t id, VideoToolboxEncoderError error) {
    std::lock_guard lock(mutex);
    submitted_at.erase(id);
    if (pending.erase(id) == 0) {
      return;
    }
    ++statistics.failed_frames;
    statistics.pending_frames = static_cast<std::uint32_t>(pending.size());
    force_next_keyframe = true;
    last_error = std::move(error);
  }

  void Emit(std::uint64_t callback_generation,
            std::uint64_t id,
            common::H264AccessUnit access_unit) {
    common::H264AccessUnitSink current_sink;
    std::optional<double> encode_ms;
    {
      std::lock_guard lock(mutex);
      const auto submitted = submitted_at.find(id);
      if (submitted != submitted_at.end()) {
        encode_ms = std::chrono::duration<double, std::milli>(
                        std::chrono::steady_clock::now() - submitted->second)
                        .count();
        submitted_at.erase(submitted);
      }
      if (!accepting || generation != callback_generation ||
          pending.erase(id) == 0) {
        ++statistics.ignored_late_outputs;
        return;
      }
      statistics.pending_frames = static_cast<std::uint32_t>(pending.size());
      if (!access_unit.IsValid() ||
          access_unit.bytes.size() > max_access_unit_bytes) {
        ++statistics.failed_frames;
        last_error = {
            VideoToolboxEncoderErrorCode::kAccessUnitTooLarge,
            "backend returned an invalid or oversized H.264 access unit"};
        force_next_keyframe = true;
        return;
      }
      ++statistics.emitted_access_units;
      statistics.emitted_access_unit_bytes += access_unit.bytes.size();
      if (access_unit.keyframe) {
        frames_since_key = 0;
      } else if (frames_since_key < std::numeric_limits<std::uint32_t>::max()) {
        ++frames_since_key;
      }
      current_sink = sink;
    }
    // A keyframe carries its parameter sets and the session's warm-up cost; the
    // governor's median ignores the odd slow frame, so it is fed unfiltered.
    if (encode_ms.has_value() && speed != nullptr) speed->OnEncoded(*encode_ms);
    current_sink(std::move(access_unit));
  }

  void Fail(std::uint64_t callback_generation,
            std::uint64_t id,
            VideoToolboxEncoderError error) {
    std::lock_guard lock(mutex);
    submitted_at.erase(id);
    if (!accepting || generation != callback_generation ||
        pending.erase(id) == 0) {
      ++statistics.ignored_late_outputs;
      return;
    }
    statistics.pending_frames = static_cast<std::uint32_t>(pending.size());
    ++statistics.failed_frames;
    force_next_keyframe = true;
    last_error = std::move(error);
  }

  void Stop() {
    std::lock_guard lock(mutex);
    ++generation;
    accepting = false;
    force_next_keyframe = false;
    pending.clear();
    submitted_at.clear();
    frames_since_key = 0;
    refresh.Reset();
    statistics.pending_frames = 0;
    sink = {};
  }
};

}  // namespace

namespace video_toolbox_detail {

bool CopyBgraFrameRows(const common::CapturedFrame& frame,
                       std::byte* destination,
                       std::size_t destination_row_bytes,
                       std::size_t destination_size,
                       std::uint64_t* copied_bytes,
                       VideoToolboxEncoderError* error) {
  if (!frame.IsValid() ||
      frame.pixel_format != common::PixelFormat::kBgra8888) {
    if (error != nullptr) {
      *error = {
          VideoToolboxEncoderErrorCode::kUnsupportedFrame,
          "encoder requires a valid BGRA8888 frame with explicit row_bytes"};
    }
    return false;
  }
  const std::size_t visible_row_bytes =
      static_cast<std::size_t>(frame.encoded_pixels.width) * 4;
  const std::uint64_t required_destination =
      static_cast<std::uint64_t>(destination_row_bytes) *
      frame.encoded_pixels.height;
  if (destination == nullptr || destination_row_bytes < visible_row_bytes ||
      required_destination == 0 || required_destination > destination_size) {
    if (error != nullptr) {
      *error = {VideoToolboxEncoderErrorCode::kPixelBufferAllocationFailed,
                "VideoToolbox input buffer has an invalid bounded row layout"};
    }
    return false;
  }

  const std::byte* source = frame.MapCpuBytes();
  if (source == nullptr) {
    if (error != nullptr) {
      *error = {
          VideoToolboxEncoderErrorCode::kUnsupportedFrame,
          "frame backing storage could not be mapped for CPU BGRA copy"};
    }
    return false;
  }
  for (std::uint32_t row = 0; row < frame.encoded_pixels.height; ++row) {
    std::byte* destination_row =
        destination + static_cast<std::size_t>(row) * destination_row_bytes;
    std::memset(destination_row, 0, destination_row_bytes);
    std::memcpy(destination_row,
                source + static_cast<std::size_t>(row) * frame.row_bytes,
                visible_row_bytes);
  }
  if (copied_bytes != nullptr) {
    *copied_bytes = static_cast<std::uint64_t>(destination_row_bytes) *
                    frame.encoded_pixels.height;
  }
  return true;
}

bool ConvertAvccPayloadToAnnexB(
    const std::vector<std::vector<std::byte>>& parameter_sets,
    std::span<const std::byte> avcc,
    std::size_t nal_length_bytes,
    std::size_t max_output_bytes,
    std::vector<std::byte>* annex_b,
    VideoToolboxEncoderError* error) {
  if (annex_b == nullptr || nal_length_bytes == 0 || nal_length_bytes > 4 ||
      avcc.empty()) {
    if (error != nullptr) {
      *error = {VideoToolboxEncoderErrorCode::kMalformedAccessUnit,
                "invalid bounded AVCC conversion input"};
    }
    return false;
  }
  annex_b->clear();
  for (const auto& parameter_set : parameter_sets) {
    if (!AppendAnnexBNal(
            reinterpret_cast<const std::uint8_t*>(parameter_set.data()),
            parameter_set.size(), max_output_bytes, annex_b)) {
      if (error != nullptr) {
        *error = {VideoToolboxEncoderErrorCode::kAccessUnitTooLarge,
                  "H.264 parameter sets exceed the bounded Annex-B output"};
      }
      annex_b->clear();
      return false;
    }
  }

  std::size_t offset = 0;
  while (offset < avcc.size()) {
    if (avcc.size() - offset < nal_length_bytes) {
      if (error != nullptr) {
        *error = {VideoToolboxEncoderErrorCode::kMalformedAccessUnit,
                  "truncated AVCC NAL length"};
      }
      annex_b->clear();
      return false;
    }
    std::size_t nal_size = 0;
    for (std::size_t index = 0; index < nal_length_bytes; ++index) {
      nal_size =
          (nal_size << 8) | static_cast<std::uint8_t>(avcc[offset + index]);
    }
    offset += nal_length_bytes;
    if (nal_size == 0 || nal_size > avcc.size() - offset ||
        !AppendAnnexBNal(
            reinterpret_cast<const std::uint8_t*>(avcc.data() + offset),
            nal_size, max_output_bytes, annex_b)) {
      if (error != nullptr) {
        *error = {VideoToolboxEncoderErrorCode::kMalformedAccessUnit,
                  "invalid or oversized AVCC NAL unit"};
      }
      annex_b->clear();
      return false;
    }
    offset += nal_size;
  }
  return !annex_b->empty();
}

ScopedForceZeroCopySubmitFailureForTest::
    ScopedForceZeroCopySubmitFailureForTest(
        ZeroCopyFailureModeForTest mode) noexcept
    : previous_mode_(g_zero_copy_failure_mode_for_test) {
  g_zero_copy_failure_mode_for_test = mode;
}

ScopedForceZeroCopySubmitFailureForTest::
    ~ScopedForceZeroCopySubmitFailureForTest() {
  g_zero_copy_failure_mode_for_test = previous_mode_;
}

struct ScopedZeroCopyCallbackGateForTest::State {
  std::shared_ptr<ZeroCopyCallbackGateControl> control =
      std::make_shared<ZeroCopyCallbackGateControl>();
};

ScopedZeroCopyCallbackGateForTest::ScopedZeroCopyCallbackGateForTest(
    bool fail_callback)
    : state_(std::make_shared<State>()), previous_(nullptr) {
  state_->control->fail_callback = fail_callback;
  auto prev_state = std::make_shared<State>();
  std::lock_guard lock(ZeroCopyCallbackGateMutex());
  prev_state->control = ActiveZeroCopyCallbackGateSlot();
  previous_ = std::move(prev_state);
  ActiveZeroCopyCallbackGateSlot() = state_->control;
}

ScopedZeroCopyCallbackGateForTest::~ScopedZeroCopyCallbackGateForTest() {
  Release();
  std::lock_guard lock(ZeroCopyCallbackGateMutex());
  if (ActiveZeroCopyCallbackGateSlot() == state_->control) {
    ActiveZeroCopyCallbackGateSlot() =
        previous_ ? previous_->control : nullptr;
  }
}

bool ScopedZeroCopyCallbackGateForTest::WaitUntilEntered(
    std::uint32_t timeout_ms) {
  std::unique_lock lock(state_->control->mutex);
  return state_->control->cv.wait_for(
      lock, std::chrono::milliseconds(timeout_ms),
      [this]() { return state_->control->entered; });
}

void ScopedZeroCopyCallbackGateForTest::Release() {
  std::lock_guard lock(state_->control->mutex);
  state_->control->released = true;
  state_->control->cv.notify_all();
}

ScopedBitratePropertyFailureForTest::ScopedBitratePropertyFailureForTest(
    bool fail_data_rate_limits) noexcept
    : previous_(g_fail_data_rate_limits_for_test) {
  g_fail_data_rate_limits_for_test = fail_data_rate_limits;
}

ScopedBitratePropertyFailureForTest::~ScopedBitratePropertyFailureForTest() {
  g_fail_data_rate_limits_for_test = previous_;
}

}  // namespace video_toolbox_detail

bool VideoToolboxEncoderLimits::IsValid() const noexcept {
  return max_pending_frames > 0 &&
         max_pending_frames <= kMaximumPendingFrames && max_dimension > 0 &&
         max_dimension <= kMaximumDimension && max_input_bytes > 0 &&
         max_copy_bytes_per_frame >= max_input_bytes &&
         max_access_unit_bytes > 0;
}

class VideoToolboxH264Encoder::Impl {
 public:
  Impl(std::unique_ptr<VideoToolboxEncoderBackend> backend,
       VideoToolboxEncoderPolicy policy,
       VideoToolboxEncoderLimits limits)
      : backend_(std::move(backend)), policy_(policy), limits_(limits) {
    state_->max_pending_frames = limits_.max_pending_frames;
    state_->max_access_unit_bytes = limits_.max_access_unit_bytes;
    state_->speed = speed_;
  }

  bool HardwareEncoderAvailable() {
    return backend_ != nullptr && backend_->HardwareEncoderAvailable();
  }

  common::ReadinessState ProbeReadiness() {
    if (!backend_ || !limits_.IsValid()) {
      return common::ReadinessState::kUnavailable;
    }
    if (backend_->HardwareEncoderAvailable()) {
      return common::ReadinessState::kReady;
    }
    return policy_.allow_apple_software_fallback &&
                   policy_.apple_software_fallback_qualified &&
                   backend_->AppleSoftwareEncoderAvailable()
               ? common::ReadinessState::kReady
               : common::ReadinessState::kUnavailable;
  }

  bool Configure(const common::EncoderConfiguration& configuration,
                 common::H264AccessUnitSink sink) {
    // One rebuild at a time: the quality ladder (rate-update thread) and the
    // speed governor (capture thread) can both ask for one, and two overlapping
    // rebuilds would race on the backend's session.
    std::lock_guard<std::recursive_mutex> rebuild(rebuild_mutex_);
    common::EncoderConfiguration requested = configuration;
    bool fold_pending_selection = false;
    {
      std::lock_guard lock(mutex_);
      // A preference may arrive before VideoToolbox has an active session.
      // Fold it into the first configuration instead of rejecting it. When a
      // live reconfigure is already in progress, the caller's clamped
      // configuration is authoritative and must not be overwritten by the
      // raw request (which may be below the encoder's minimum bitrate).
      fold_pending_selection = !configuration_.has_value() || !sink_;
      if (fold_pending_selection && requested_selection_.has_value()) {
        requested.encoded_pixels = {
            static_cast<std::uint32_t>(requested_selection_->width),
            static_cast<std::uint32_t>(requested_selection_->height)};
        requested.frame_rate = static_cast<std::uint32_t>(requested_selection_->fps);
        requested.bitrate_bps = requested_selection_->bitrate_bps;
      }
    }
    Stop();
    if (!backend_ || !limits_.IsValid() || !sink ||
        !IsValidConfiguration(requested, limits_)) {
      std::lock_guard lock(mutex_);
      last_error_ = {VideoToolboxEncoderErrorCode::kInvalidConfiguration,
                     "invalid VideoToolbox encoder configuration"};
      return false;
    }

    std::uint64_t generation = 0;
    {
      std::lock_guard lock(state_->mutex);
      generation = ++state_->generation;
      // Latency-first keeps one frame in flight: the encoder always works on
      // the newest frame and never on a queue of stale ones.
      state_->latency_first = requested.latency_first;
      state_->bitrate_bps = requested.bitrate_bps;
      state_->expected_pixels = requested.encoded_pixels;
      state_->max_pending_frames =
          requested.latency_first ? 1U : limits_.max_pending_frames;
    }
    latency_first_.store(requested.latency_first,
                         std::memory_order_relaxed);
    // Disarmed until Reconfigure() proves the configuration came from a ladder
    // selection; it re-arms the governor after a successful rebuild.
    speed_->armed.store(false, std::memory_order_relaxed);
    if (requested.latency_first) {
      // A new session: the old one's timings no longer describe it.
      std::lock_guard lock(speed_->mutex);
      speed_->governor.ClearWindow();
    }
    const auto state = state_;
    auto output_sink = [state, generation](std::uint64_t id,
                                           common::H264AccessUnit access_unit) {
      state->Emit(generation, id, std::move(access_unit));
    };
    auto error_sink = [state, generation](std::uint64_t id,
                                          VideoToolboxEncoderError error) {
      state->Fail(generation, id, std::move(error));
    };

    VideoToolboxEncoderError hardware_error;
    bool configured = false;
    VideoToolboxEncoderKind kind = VideoToolboxEncoderKind::kNone;
    if (backend_->HardwareEncoderAvailable()) {
      configured = backend_->Configure(
          requested, VideoToolboxEncoderKind::kHardware, output_sink,
          error_sink, limits_, &hardware_error);
      if (configured) {
        kind = VideoToolboxEncoderKind::kHardware;
      }
    } else {
      hardware_error = {VideoToolboxEncoderErrorCode::kHardwareUnavailable,
                        "VideoToolbox H.264 hardware encoder is unavailable"};
    }

    if (!configured) {
      backend_->Stop();
      if (!policy_.allow_apple_software_fallback ||
          !policy_.apple_software_fallback_qualified) {
        std::lock_guard lock(mutex_);
        last_error_ = hardware_error.IsError()
                          ? std::move(hardware_error)
                          : VideoToolboxEncoderError{
                                VideoToolboxEncoderErrorCode::
                                    kSoftwareFallbackUnqualified,
                                "Apple software fallback is not qualified"};
        return false;
      }
      if (!backend_->AppleSoftwareEncoderAvailable()) {
        std::lock_guard lock(mutex_);
        last_error_ = {
            VideoToolboxEncoderErrorCode::kSoftwareFallbackUnqualified,
            "qualified Apple software H.264 encoder is unavailable"};
        return false;
      }
      VideoToolboxEncoderError software_error;
      configured = backend_->Configure(
          requested, VideoToolboxEncoderKind::kQualifiedAppleSoftware,
          output_sink, error_sink, limits_, &software_error);
      if (!configured) {
        std::lock_guard lock(mutex_);
        last_error_ =
            software_error.IsError()
                ? std::move(software_error)
                : VideoToolboxEncoderError{
                      VideoToolboxEncoderErrorCode::kEncoderCreationFailed,
                      "qualified Apple software encoder failed to configure"};
        return false;
      }
      kind = VideoToolboxEncoderKind::kQualifiedAppleSoftware;
    }

    {
      std::lock_guard lock(state_->mutex);
      state_->accepting = true;
      state_->force_next_keyframe = true;
      state_->sink = sink;
      state_->last_error = {};
    }
    {
      std::lock_guard lock(mutex_);
      configuration_ = requested;
      bitrate_synced_ = true;
      sink_ = std::move(sink);
      active_kind_ = kind;
      last_error_ = {};
    }
    return true;
  }

  bool Encode(common::CapturedFrame frame, bool request_keyframe) {
    if (latency_first_.load(std::memory_order_relaxed)) {
      ApplyGovernorIfChanged();
    }
    auto submission = state_->Begin(frame, request_keyframe);
    if (!submission.has_value()) {
      return false;
    }
    bool used_zero_copy = false;
    VideoToolboxEncoderError error;
    if (!backend_->EncodeWithPath(submission->first, frame, submission->second,
                                  &used_zero_copy, &error)) {
      if (!error.IsError()) {
        error = {VideoToolboxEncoderErrorCode::kEncodeFailed,
                  "VideoToolbox backend rejected the frame"};
      }
      state_->Reject(submission->first, error);
      std::lock_guard lock(mutex_);
      last_error_ = std::move(error);
      return false;
    }
    std::lock_guard lock(state_->mutex);
    ++state_->statistics.accepted_frames;
    if (used_zero_copy) {
      ++state_->statistics.zero_copy_frames;
    } else {
      ++state_->statistics.copied_frames;
    }
    return true;
  }

  bool Reconfigure(const imcodes::rd::QualitySelection& selection) {
    std::lock_guard<std::recursive_mutex> rebuild(rebuild_mutex_);
    if (selection.width <= 0 || selection.height <= 0 || selection.fps <= 0) {
      std::lock_guard lock(mutex_);
      last_error_ = {VideoToolboxEncoderErrorCode::kInvalidConfiguration,
                     "common quality selection is invalid"};
      return false;
    }
    common::H264AccessUnitSink sink;
    common::H264Profile profile = common::H264Profile::kConstrainedBaseline;
    bool latency_first = false;
    {
      std::lock_guard lock(mutex_);
      // Keep the request if the peer is still opening; Configure() folds it
      // into the first live VideoToolbox session.
      requested_selection_ = selection;
      requested_selection_->id = "requested";
      if (!configuration_.has_value() || !sink_) return true;
      sink = sink_;
      profile = configuration_->profile;
      latency_first = configuration_->latency_first;
    }
    // Congestion control chose `selection` from what the NETWORK can carry;
    // it has no visibility into whether THIS encoder can actually keep up
    // producing it. Discount its bitrate by any locally observed backlog and
    // re-run the same ladder with `selection`'s own dimensions as the
    // ceiling, so a struggling encoder can land on a smaller/slower rung
    // than the network alone would have chosen -- never a larger one.
    imcodes::rd::QualitySelection effective = selection;
    const std::uint32_t backlog_pressure = state_->BacklogPressure();
    if (backlog_pressure > 0) {
      const std::uint32_t pressured_bitrate =
          imcodes::rd::ApplyEncodeBacklogPressure(selection.bitrate_bps,
                                                  backlog_pressure);
      if (pressured_bitrate < selection.bitrate_bps) {
        // Bounded by the rung already chosen in BOTH dimensions and rate: a
        // viewer who asked for 15 fps must not be bumped to a 30 fps rung
        // just because it is smaller.
        imcodes::rd::QualityPreference bound;
        bound.max_fps = selection.fps;
        const imcodes::rd::QualitySelection candidate =
            imcodes::rd::SelectQuality(pressured_bitrate, selection.width,
                                       selection.height, bound);
        const bool changes_resolution_or_rate =
            candidate.width != selection.width ||
            candidate.height != selection.height ||
            candidate.fps != selection.fps;
        if (!changes_resolution_or_rate) {
          // A bitrate-only discount keeps the running session (see the
          // encoded_pixels/frame_rate match below) -- cheap regardless of
          // how often it happens, so it is never cooled down.
          effective = candidate;
        } else {
          const auto now = std::chrono::steady_clock::now();
          if (now - last_backlog_resolution_change_ >=
              kBacklogResolutionChangeCooldown) {
            effective = candidate;
            last_backlog_resolution_change_ = now;
          }
          // Still within the cooldown: keep `selection` (the network's own
          // pick, already assigned above) rather than rebuild the session
          // again so soon after the last backlog-driven change.
        }
      }
    }
    if (latency_first) {
      // Resolution is the last thing given up: the governor asks for a smaller
      // size only when one frame alone takes too long for the picture to stay
      // current (see encode_speed_governor.h).
      int level = 0;
      {
        std::lock_guard lock(speed_->mutex);
        // Ultra/4K is an explicit resolution contract. It may shed frame rate
        // or bitrate under pressure, but the encoder backlog governor must not
        // silently turn it into a 1440p/1080p stream.
        const bool preserve_ultra_resolution =
            std::strncmp(effective.id, "2160p", 5) == 0;
        speed_->governor.SetMaxLevel(
            preserve_ultra_resolution
                ? 0
                : imcodes::rd::MaxEncodeSpeedLevel(effective.width,
                                                   effective.height));
        level = speed_->governor.level();
        speed_->level.store(level, std::memory_order_relaxed);
      }
      const imcodes::rd::EncodeSize sized = imcodes::rd::ApplyEncodeSpeedLevel(
          effective.width, effective.height, level);
      effective.width = sized.width;
      effective.height = sized.height;
      applied_level_.store(level, std::memory_order_relaxed);
    }
    common::EncoderConfiguration next{
        .encoded_pixels = {static_cast<std::uint32_t>(effective.width),
                           static_cast<std::uint32_t>(effective.height)},
        .frame_rate = static_cast<std::uint32_t>(effective.fps),
        // Congestion control reports whatever it currently estimates, which
        // on a fresh or constrained path is far below what VideoToolbox
        // accepts. Clamp rather than refuse.
        .bitrate_bps = std::clamp(effective.bitrate_bps, kMinimumBitrateBps,
                                  kMaximumBitrateBps),
        .profile = profile,
        .latency_first = latency_first,
    };
    bool bitrate_only = false;
    bool same_bitrate = false;
    {
      std::lock_guard lock(mutex_);
      // Rebuilding the compression session costs a keyframe. A target that
      // changes only the bitrate keeps the running session and updates the live
      // VideoToolbox rate properties in place.
      if (configuration_.has_value() &&
          configuration_->encoded_pixels.width == next.encoded_pixels.width &&
          configuration_->encoded_pixels.height == next.encoded_pixels.height &&
          configuration_->frame_rate == next.frame_rate) {
        // Already the size the ladder wants (e.g. a display smaller than the
        // top rung): the running session is the ladder's, so the governor may
        // start steering it.
        if (latency_first) speed_->armed.store(true, std::memory_order_relaxed);
        bitrate_only = true;
        same_bitrate = bitrate_synced_ &&
                       configuration_->bitrate_bps == next.bitrate_bps;
      } else if (!IsValidConfiguration(next, limits_)) {
        // Validate before Configure(): it stops the running session first, and
        // a refused configuration would leave the stream with no encoder at all.
        last_error_ = {VideoToolboxEncoderErrorCode::kInvalidConfiguration,
                       "quality selection outside encoder limits"};
        return false;
      }
    }
    if (bitrate_only) {
      if (!same_bitrate && backend_ != nullptr) {
        VideoToolboxEncoderError rate_error;
        if (backend_->UpdateBitrate(next.bitrate_bps, &rate_error)) {
          std::lock_guard lock(mutex_);
          if (configuration_.has_value()) {
            configuration_->bitrate_bps = next.bitrate_bps;
          }
          bitrate_synced_ = true;
        } else {
          // A live VTSessionSetProperty failure is non-fatal: keep the active
          // session running, mark rate state unsynced so any retry (even back
          // to the previous cached bitrate) re-applies both properties, and
          // surface last_error_.
          std::lock_guard lock(mutex_);
          bitrate_synced_ = false;
          if (rate_error.IsError()) {
            last_error_ = std::move(rate_error);
          }
        }
      }
      // The session keeps running, and the current target is what the static
      // refresh weighs ("can the link carry a sharper keyframe?"). Taken after
      // `mutex_` is released: LastError() nests the two the other way round.
      std::lock_guard lock(state_->mutex);
      state_->bitrate_bps = next.bitrate_bps;
      return true;
    }
    if (!Configure(next, std::move(sink))) return false;
    if (latency_first) speed_->armed.store(true, std::memory_order_relaxed);
    // The encoded size changed: let a capture that can scale follow it. Outside
    // every lock; the observer must not block.
    std::function<void()> observer;
    {
      std::lock_guard lock(mutex_);
      observer = observer_;
    }
    if (observer) observer();
    return true;
  }

  void SetConfigurationObserver(std::function<void()> observer) {
    std::lock_guard lock(mutex_);
    observer_ = std::move(observer);
  }

  void Stop() noexcept {
    state_->Stop();
    if (backend_) {
      backend_->Stop();
    }
    std::lock_guard lock(mutex_);
    configuration_.reset();
    bitrate_synced_ = false;
    sink_ = {};
    active_kind_ = VideoToolboxEncoderKind::kNone;
  }

  VideoToolboxEncoderKind ActiveEncoderKind() const noexcept {
    std::lock_guard lock(mutex_);
    return active_kind_;
  }

  std::optional<common::EncoderConfiguration> Configuration() const {
    std::lock_guard lock(mutex_);
    return configuration_;
  }

  VideoToolboxEncoderError LastError() const {
    std::lock_guard lock(state_->mutex);
    if (state_->last_error.IsError()) {
      return state_->last_error;
    }
    std::lock_guard own_lock(mutex_);
    return last_error_;
  }

  VideoToolboxEncoderStatistics Statistics() const {
    VideoToolboxEncoderStatistics statistics;
    {
      std::lock_guard lock(state_->mutex);
      statistics = state_->statistics;
    }
    statistics.speed_governor_level = static_cast<std::uint32_t>(
        std::max(0, speed_->level.load(std::memory_order_relaxed)));
    return statistics;
  }

 private:
  // Called at the start of every latency-first Encode(): if the speed governor
  // has moved since the last configuration, re-apply the ladder's request with
  // the new level. Runs on the capture thread, which is the one thread that
  // knows frames are flowing; the session rebuild costs one dropped keyframe.
  void ApplyGovernorIfChanged() {
    const int level = speed_->level.load(std::memory_order_relaxed);
    if (level == applied_level_.load(std::memory_order_relaxed)) return;
    std::optional<imcodes::rd::QualitySelection> requested;
    {
      std::lock_guard lock(mutex_);
      requested = requested_selection_;
    }
    if (!requested.has_value()) {
      applied_level_.store(level, std::memory_order_relaxed);
      return;
    }
    (void)Reconfigure(*requested);
  }

  std::unique_ptr<VideoToolboxEncoderBackend> backend_;
  VideoToolboxEncoderPolicy policy_;
  VideoToolboxEncoderLimits limits_;
  std::recursive_mutex rebuild_mutex_;  // Configure/Reconfigure; Reconfigure calls Configure.
  std::shared_ptr<SpeedControl> speed_ = std::make_shared<SpeedControl>();
  std::atomic<bool> latency_first_{false};
  std::atomic<int> applied_level_{0};
  std::optional<imcodes::rd::QualitySelection> requested_selection_;
  std::function<void()> observer_;
  std::shared_ptr<DeliveryState> state_ = std::make_shared<DeliveryState>();
  mutable std::mutex mutex_;
  std::optional<common::EncoderConfiguration> configuration_;
  bool bitrate_synced_ = false;
  common::H264AccessUnitSink sink_;
  VideoToolboxEncoderKind active_kind_ = VideoToolboxEncoderKind::kNone;
  VideoToolboxEncoderError last_error_;
  // Only touched from Reconfigure(), same as the rest of that function's own
  // locals -- see kBacklogResolutionChangeCooldown above.
  std::chrono::steady_clock::time_point last_backlog_resolution_change_ =
      std::chrono::steady_clock::time_point::min();
};

VideoToolboxH264Encoder::VideoToolboxH264Encoder(
    VideoToolboxEncoderPolicy policy,
    VideoToolboxEncoderLimits limits)
    : impl_(std::make_unique<Impl>(
          std::make_unique<AppleVideoToolboxEncoderBackend>(),
          policy,
          limits)) {}

VideoToolboxH264Encoder::VideoToolboxH264Encoder(
    std::unique_ptr<VideoToolboxEncoderBackend> backend,
    VideoToolboxEncoderPolicy policy,
    VideoToolboxEncoderLimits limits)
    : impl_(std::make_unique<Impl>(std::move(backend), policy, limits)) {}

VideoToolboxH264Encoder::~VideoToolboxH264Encoder() {
  Stop();
}

common::ReadinessState VideoToolboxH264Encoder::ProbeReadiness() {
  return impl_->ProbeReadiness();
}

bool VideoToolboxH264Encoder::HardwareEncoderAvailable() {
  return impl_->HardwareEncoderAvailable();
}

bool VideoToolboxH264Encoder::Configure(
    const common::EncoderConfiguration& configuration,
    common::H264AccessUnitSink sink) {
  return impl_->Configure(configuration, std::move(sink));
}

bool VideoToolboxH264Encoder::Encode(common::CapturedFrame frame,
                                     bool request_keyframe) {
  return impl_->Encode(std::move(frame), request_keyframe);
}

void VideoToolboxH264Encoder::Stop() noexcept {
  impl_->Stop();
}

bool VideoToolboxH264Encoder::ReconfigureFromQualitySelection(
    const imcodes::rd::QualitySelection& selection) {
  return impl_->Reconfigure(selection);
}

common::EncoderClass VideoToolboxH264Encoder::ImplementationClass()
    const noexcept {
  switch (impl_->ActiveEncoderKind()) {
    case VideoToolboxEncoderKind::kHardware:
      return common::EncoderClass::kHardware;
    case VideoToolboxEncoderKind::kQualifiedAppleSoftware:
      return common::EncoderClass::kSoftware;
    case VideoToolboxEncoderKind::kNone:
      break;
  }
  return common::EncoderClass::kUnknown;
}

std::uint64_t VideoToolboxH264Encoder::DroppedFrames() const noexcept {
  return impl_->Statistics().dropped_backpressure_frames;
}

void VideoToolboxH264Encoder::SetConfigurationObserver(
    std::function<void()> observer) {
  impl_->SetConfigurationObserver(std::move(observer));
}

VideoToolboxEncoderKind VideoToolboxH264Encoder::ActiveEncoderKind()
    const noexcept {
  return impl_->ActiveEncoderKind();
}

std::optional<common::EncoderConfiguration>
VideoToolboxH264Encoder::Configuration() const {
  return impl_->Configuration();
}

VideoToolboxEncoderError VideoToolboxH264Encoder::LastError() const {
  return impl_->LastError();
}

VideoToolboxEncoderStatistics VideoToolboxH264Encoder::Statistics() const {
  return impl_->Statistics();
}

}  // namespace imcodes::remote_desktop::macos
