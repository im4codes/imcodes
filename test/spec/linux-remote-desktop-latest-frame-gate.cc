#include "../../native/linux-remote-desktop/latest_frame_publish_gate.h"

#include <atomic>
#include <cstdint>
#include <cstdio>
#include <memory>
#include <mutex>
#include <thread>
#include <vector>

namespace {

using imcodes::remote_desktop::linux_platform::LatestFramePublishGate;

struct FakeFrame {
  int seq = 0;
};

struct EmittedEvent {
  int seq = 0;
  std::int64_t timestamp_us = 0;
  bool is_live = false;
};

bool Check(bool cond, const char* msg) {
  if (!cond) {
    std::fprintf(stderr, "FAIL: %s\n", msg);
    return false;
  }
  return true;
}

}  // namespace

int main() {
  // 1. Single-threaded baseline & stale-timestamp monotonicity counterfactuals.
  {
    LatestFramePublishGate<std::shared_ptr<FakeFrame>> gate;
    std::vector<EmittedEvent> emitted;
    if (!Check(!gate.PublishLatest(500, [&](auto f, std::int64_t ts) {
          emitted.push_back({f->seq, ts, false});
        }),
               "empty gate replay returns false")) {
      return 1;
    }
    gate.PublishLive(std::make_shared<FakeFrame>(FakeFrame{1}), 100,
                     [&](auto f, std::int64_t ts) {
                       emitted.push_back({f->seq, ts, true});
                     });
    // Out-of-order / equal timestamp is clamped strictly > last_timestamp_us_.
    if (!Check(gate.PublishLatest(50, [&](auto f, std::int64_t ts) {
          emitted.push_back({f->seq, ts, false});
        }),
               "replay after live frame succeeds")) {
      return 2;
    }
    if (!Check(emitted.size() == 2 && emitted[0].timestamp_us == 100 &&
                   emitted[1].timestamp_us == 101 && emitted[1].seq == 1,
               "replay timestamp stays strictly monotonic")) {
      return 3;
    }
  }

  // 2. Concurrent interleaved capture + replay stress test: timestamps must stay
  // strictly increasing and replay must never emit a seq older than any
  // previously emitted live frame.
  {
    LatestFramePublishGate<std::shared_ptr<FakeFrame>> gate;
    std::mutex log_mutex;
    std::vector<EmittedEvent> log;
    log.reserve(4000);
    std::atomic<bool> capture_done{false};

    std::thread capture_thread([&] {
      for (int i = 1; i <= 1000; ++i) {
        auto frame = std::make_shared<FakeFrame>(FakeFrame{i});
        gate.PublishLive(frame, static_cast<std::int64_t>(i * 10),
                         [&](std::shared_ptr<FakeFrame> buf, std::int64_t ts) {
                           std::lock_guard<std::mutex> lk(log_mutex);
                           log.push_back({buf->seq, ts, true});
                         });
      }
      capture_done.store(true, std::memory_order_release);
    });

    std::thread replay_thread([&] {
      std::int64_t clock_us = 1;
      while (!capture_done.load(std::memory_order_acquire)) {
        gate.PublishLatest(
            clock_us++,
            [&](std::shared_ptr<FakeFrame> buf, std::int64_t ts) {
              std::lock_guard<std::mutex> lk(log_mutex);
              log.push_back({buf->seq, ts, false});
            });
      }
      // Final replay after capture completes must reflect seq == 1000.
      gate.PublishLatest(
          clock_us + 10000,
          [&](std::shared_ptr<FakeFrame> buf, std::int64_t ts) {
            std::lock_guard<std::mutex> lk(log_mutex);
            log.push_back({buf->seq, ts, false});
          });
    });

    capture_thread.join();
    replay_thread.join();

    if (!Check(!log.empty(), "interleaved run produced events")) return 4;
    std::int64_t prev_ts = 0;
    int max_live_seq = 0;
    for (const auto& ev : log) {
      if (!Check(ev.timestamp_us > prev_ts,
                 "timestamps must stay strictly monotonic across live+replay")) {
        return 5;
      }
      prev_ts = ev.timestamp_us;
      if (ev.is_live) {
        if (!Check(ev.seq > max_live_seq, "live seq strictly increases")) {
          return 6;
        }
        max_live_seq = ev.seq;
      } else {
        if (!Check(ev.seq >= max_live_seq,
                   "replay must never overtake newer live frame with stale frame")) {
          return 7;
        }
      }
    }
    if (!Check(log.back().seq == 1000 && !log.back().is_live,
               "final replay sees newest live frame")) {
      return 8;
    }
  }

  std::printf("linux latest-frame publish gate tests passed\n");
  return 0;
}
