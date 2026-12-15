#ifndef IMCODES_LINUX_REMOTE_DESKTOP_LATEST_FRAME_PUBLISH_GATE_H_
#define IMCODES_LINUX_REMOTE_DESKTOP_LATEST_FRAME_PUBLISH_GATE_H_

#include <algorithm>
#include <cstdint>
#include <mutex>
#include <utility>

namespace imcodes::remote_desktop::linux_platform {

// Serializes live capture frame delivery and immediate cached-frame replay under
// one publish mutex so cached state update, strictly monotonic timestamp
// allocation, and sink emission happen atomically without replay overtaking a
// newer live capture.
template <typename Buffer>
class LatestFramePublishGate {
 public:
  template <typename EmitFn>
  void PublishLive(Buffer buffer,
                   std::int64_t capture_time_us,
                   EmitFn&& emit) {
    std::lock_guard<std::mutex> lock(mutex_);
    const std::int64_t timestamp_us =
        std::max(last_timestamp_us_ + 1, capture_time_us);
    last_timestamp_us_ = timestamp_us;
    last_buffer_ = buffer;
    emit(std::move(buffer), timestamp_us);
  }

  template <typename EmitFn>
  bool PublishLatest(std::int64_t now_us, EmitFn&& emit) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (!last_buffer_) return false;
    const std::int64_t timestamp_us =
        std::max(last_timestamp_us_ + 1, now_us);
    last_timestamp_us_ = timestamp_us;
    Buffer copy = last_buffer_;
    emit(std::move(copy), timestamp_us);
    return true;
  }

 private:
  std::mutex mutex_;
  Buffer last_buffer_{};
  std::int64_t last_timestamp_us_ = 0;
};

}  // namespace imcodes::remote_desktop::linux_platform

#endif  // IMCODES_LINUX_REMOTE_DESKTOP_LATEST_FRAME_PUBLISH_GATE_H_
