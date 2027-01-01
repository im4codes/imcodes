#pragma once

#import <CoreFoundation/CoreFoundation.h>
#import <CoreGraphics/CoreGraphics.h>
#include <dispatch/dispatch.h>
#include <dlfcn.h>
#include <unistd.h>

#include <cstdint>

namespace imcodes::aidesk::cu_server {

struct SkyLightHitTestApi {
  using MainConnectionIDFn = int (*)();
  using FindWindowAndOwnerFn = int (*)(
      int cid,
      int zero1,
      int one_filter,
      int zero2,
      const CGPoint* point,
      CGPoint* out_local_point,
      uint32_t* out_window_id,
      int* out_owner_cid);
  using ConnectionGetPIDFn = int (*)(int cid, pid_t* out_pid);

  void* handle = nullptr;
  MainConnectionIDFn main_connection_id = nullptr;
  FindWindowAndOwnerFn find_window_and_owner = nullptr;
  ConnectionGetPIDFn connection_get_pid = nullptr;

  bool is_find_ready() const {
    return main_connection_id != nullptr && find_window_and_owner != nullptr;
  }
};

inline const SkyLightHitTestApi& LoadSkyLightHitTestApi() {
  static SkyLightHitTestApi api;
  static dispatch_once_t once_token;
  dispatch_once(&once_token, ^{
    api.handle = dlopen(
        "/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight",
        RTLD_LAZY);
    if (!api.handle) return;
    api.main_connection_id = reinterpret_cast<SkyLightHitTestApi::MainConnectionIDFn>(
        dlsym(api.handle, "SLSMainConnectionID"));
    api.find_window_and_owner = reinterpret_cast<SkyLightHitTestApi::FindWindowAndOwnerFn>(
        dlsym(api.handle, "SLSFindWindowAndOwner"));
    api.connection_get_pid = reinterpret_cast<SkyLightHitTestApi::ConnectionGetPIDFn>(
        dlsym(api.handle, "SLSConnectionGetPID"));
  });
  return api;
}

// Queries WindowServer's real mouse hit-test target at screen point |pt|.
// Returns true iff a valid window ID (> 0) was resolved.
// Leaves *outPid at 0 when the owning connection is unavailable (e.g., WindowServer).
inline bool QueryMacosHitTestWindow(CGPoint pt, uint32_t* outWindowId, pid_t* outPid) {
  if (outWindowId) *outWindowId = 0;
  if (outPid) *outPid = 0;
  const SkyLightHitTestApi& api = LoadSkyLightHitTestApi();
  if (!api.is_find_ready()) return false;
  int cid = api.main_connection_id();
  if (cid == 0) return false;
  CGPoint localPt = CGPointZero;
  uint32_t wid = 0;
  int ownerCid = 0;
  int rc = api.find_window_and_owner(cid, 0, 0, 0, &pt, &localPt, &wid, &ownerCid);
  if (rc != 0 || wid == 0) return false;
  if (outWindowId) *outWindowId = wid;
  if (outPid && ownerCid != 0 && api.connection_get_pid != nullptr) {
    pid_t pid = 0;
    if (api.connection_get_pid(ownerCid, &pid) == 0 && pid > 0) {
      *outPid = pid;
    }
  }
  return true;
}

// Returns true when screen point |pt| on target window |matchedWindowId| (at |matchedIdx|
// in |arr|) is occluded. Uses WindowServer hit-testing when available and |matchedWindowId > 0|,
// falling back conservatively to the CGWindowList bounding-box scan otherwise.
template <typename HitTestFn>
inline bool IsTargetWindowPointOccluded(
    NSArray* arr,
    NSUInteger matchedIdx,
    uint32_t matchedWindowId,
    CGPoint pt,
    HitTestFn&& queryHitTest) {
  if (matchedWindowId > 0) {
    uint32_t hitWid = 0;
    pid_t hitPid = 0;
    if (queryHitTest(pt, &hitWid, &hitPid) && hitWid > 0) {
      return hitWid != matchedWindowId;
    }
  }
  for (NSUInteger i = 0; i < matchedIdx; ++i) {
    NSDictionary* front = arr[i];
    NSNumber* layer = front[(id)kCGWindowLayer];
    if (!layer || layer.intValue < 0) continue;
    NSNumber* alpha = front[(id)kCGWindowAlpha];
    if (alpha && alpha.doubleValue <= 0.01) continue;
    NSDictionary* fBoundsDict = front[(id)kCGWindowBounds];
    CGRect fb = CGRectZero;
    if (!fBoundsDict ||
        !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)fBoundsDict, &fb)) {
      continue;
    }
    if (fb.size.width <= 0 || fb.size.height <= 0) continue;
    if (pt.x >= fb.origin.x && pt.x <= fb.origin.x + fb.size.width &&
        pt.y >= fb.origin.y && pt.y <= fb.origin.y + fb.size.height) {
      return true;
    }
  }
  return false;
}

// Returns true when screen point |pt| hits a window owned by |expectedPid|.
// Resolves the hit-tested window ID against |arr| first, falls back to |hitPid| if absent
// from |arr|, and falls back to the CGWindowList bounding-box scan when hit-testing is unavailable.
template <typename HitTestFn>
inline bool CheckPointHitsExpectedPid(
    NSArray* arr,
    CGPoint pt,
    pid_t expectedPid,
    HitTestFn&& queryHitTest) {
  if (expectedPid <= 0 || !arr) return false;
  uint32_t hitWid = 0;
  pid_t hitPid = 0;
  if (queryHitTest(pt, &hitWid, &hitPid) && hitWid > 0) {
    for (NSDictionary* entry in arr) {
      NSNumber* widNum = entry[(id)kCGWindowNumber];
      if (!widNum || widNum.longLongValue <= 0) continue;
      if (static_cast<uint32_t>(widNum.unsignedIntValue) == hitWid) {
        NSNumber* pidNum = entry[(id)kCGWindowOwnerPID];
        return pidNum && pidNum.intValue == expectedPid;
      }
    }
    return hitPid > 0 && hitPid == expectedPid;
  }
  for (NSDictionary* entry in arr) {
    NSNumber* layer = entry[(id)kCGWindowLayer];
    if (!layer || layer.intValue < 0) continue;
    NSNumber* alpha = entry[(id)kCGWindowAlpha];
    if (alpha && alpha.doubleValue <= 0.01) continue;
    NSDictionary* boundsDict = entry[(id)kCGWindowBounds];
    CGRect bounds = CGRectZero;
    if (!boundsDict ||
        !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &bounds)) {
      continue;
    }
    if (bounds.size.width <= 0 || bounds.size.height <= 0) continue;
    if (CGRectContainsPoint(bounds, pt)) {
      NSNumber* pidNum = entry[(id)kCGWindowOwnerPID];
      return pidNum && pidNum.intValue == expectedPid;
    }
  }
  return false;
}

}  // namespace imcodes::aidesk::cu_server
