// Compiled only by scripts/build-aidesk-app.mjs (native/macos-remote-desktop/aidesk-agent-build.json), always with -fobjc-arc: the
// remote-desktop worker build (build-worker-from-sdk.sh) excludes it.
#if !__has_feature(objc_arc)
#error "aidesk_cu_server.mm requires Objective-C ARC"
#endif

#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreFoundation/CoreFoundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ImageIO/ImageIO.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <dispatch/dispatch.h>
#include <libproc.h>
#include <poll.h>
#include <sysexits.h>
#include <sys/sysctl.h>
#include <unistd.h>

#include <algorithm>
#include <cctype>
#include <cerrno>
#include <chrono>
#include <cmath>
#include <cstring>
#include <ctime>
#include <iostream>
#include <limits>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

#include "aidesk_cu_occlusion.h"
#include "aidesk_cu_server.h"
#include "macos_permission_onboarding.h"

namespace imcodes::aidesk::cu_server {
namespace {

constexpr const char* kCuServerFlag = "--aidesk-cu-server";
constexpr size_t kMaxSnapshots = 8;
constexpr size_t kMaxTextBytes = 256 * 1024;
constexpr int kDefaultMaxNodes = 200;
constexpr int kMaxAllowedNodes = 1500;
constexpr int kDefaultMaxDepth = 20;
constexpr int kMaxAllowedDepth = 80;

struct CachedSnapshot {
  uint64_t generation = 0;
  pid_t pid = 0;
  uint64_t start_sec = 0;
  int64_t start_usec = 0;
  std::string app_key;
  NSArray* elements = nil;
};

struct FrontWindowInfo {
  NSString* app_name = nil;
  NSString* bundle_id = nil;
  NSString* window_title = nil;
  pid_t pid = 0;
  uint32_t window_id = 0;
};

bool ProcessStartTime(pid_t pid, uint64_t* out_sec, int64_t* out_usec) {
  if (pid <= 0) return false;
  int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid};
  struct kinfo_proc kp;
  size_t len = sizeof(kp);
  std::memset(&kp, 0, sizeof(kp));
  if (sysctl(mib, 4, &kp, &len, nullptr, 0) != 0 || len == 0) return false;
  *out_sec = static_cast<uint64_t>(kp.kp_proc.p_starttime.tv_sec);
  *out_usec = static_cast<int64_t>(kp.kp_proc.p_starttime.tv_usec);
  return true;
}

bool AppMatchesTarget(NSString* candidate, NSString* target) {
  if (!candidate.length || !target.length) return false;
  if ([candidate compare:target options:NSCaseInsensitiveSearch] == NSOrderedSame) return true;
  if ([target.lowercaseString hasSuffix:@".app"] && target.length > 4) {
    NSString* trimmed = [target substringToIndex:target.length - 4];
    if ([candidate compare:trimmed options:NSCaseInsensitiveSearch] == NSOrderedSame) return true;
  }
  return false;
}

NSString* BundleIdForPid(pid_t pid) {
  if (pid <= 0) return nil;
  NSRunningApplication* app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
  return app.bundleIdentifier.length > 0 ? app.bundleIdentifier : nil;
}

NSString* SanitizeInlineText(NSString* raw, NSUInteger maxLen);
id CopyAxAttr(AXUIElementRef el, CFStringRef attr);
bool ExtractAxFrame(id posVal, id sizeVal, CGRect* outFrame);

bool IsInteractiveAppWindowLayer(int layer) {
  return layer >= 0 && layer <= 19;
}

bool BoundsMatchFocusedWindow(CGRect a, CGRect b) {
  return std::fabs(a.origin.x - b.origin.x) <= 2.0 &&
         std::fabs(a.origin.y - b.origin.y) <= 2.0 &&
         std::fabs(a.size.width - b.size.width) <= 2.0 &&
         std::fabs(a.size.height - b.size.height) <= 2.0;
}

float ComputeAxHintTimeoutSec(std::chrono::steady_clock::time_point deadline,
                              std::chrono::steady_clock::time_point now) {
  auto remMs = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count();
  if (remMs <= 0) return 0.0f;
  // Strictly cap by remaining request budget (never raise 1-9ms up to 10ms) and 50ms per AX call.
  return std::min(static_cast<float>(remMs) / 1000.0f, 0.05f);
}

bool QueryAxFocusedWindowHint(pid_t activePid,
                              std::chrono::steady_clock::time_point deadline,
                              CGRect* outFrame,
                              NSString** outTitle,
                              bool* outTimedOut) {
  *outFrame = CGRectZero;
  if (outTitle) *outTitle = nil;
  if (outTimedOut) *outTimedOut = false;
  if (activePid <= 0 || !AXIsProcessTrusted()) return false;
  float timeoutSec = ComputeAxHintTimeoutSec(deadline, std::chrono::steady_clock::now());
  if (timeoutSec <= 0.0f) {
    if (outTimedOut) *outTimedOut = true;
    return false;
  }
  AXUIElementRef rawApp = AXUIElementCreateApplication(activePid);
  if (!rawApp) return false;
  id appObj = CFBridgingRelease(rawApp);
  AXUIElementRef appAx = (__bridge AXUIElementRef)appObj;
  AXUIElementSetMessagingTimeout(appAx, timeoutSec);
  id focusedWin = CopyAxAttr(appAx, kAXFocusedWindowAttribute);
  if (std::chrono::steady_clock::now() >= deadline) {
    if (outTimedOut) *outTimedOut = true;
    return false;
  }
  if (!focusedWin) return false;
  timeoutSec = ComputeAxHintTimeoutSec(deadline, std::chrono::steady_clock::now());
  if (timeoutSec <= 0.0f) {
    if (outTimedOut) *outTimedOut = true;
    return false;
  }
  AXUIElementRef winAx = (__bridge AXUIElementRef)focusedWin;
  AXUIElementSetMessagingTimeout(winAx, timeoutSec);
  NSArray* attrs = @[
    (__bridge id)kAXPositionAttribute,
    (__bridge id)kAXSizeAttribute,
    (__bridge id)kAXTitleAttribute,
  ];
  CFArrayRef rawVals = nullptr;
  AXError err = AXUIElementCopyMultipleAttributeValues(
      winAx, (__bridge CFArrayRef)attrs, 0, &rawVals);
  if (std::chrono::steady_clock::now() >= deadline) {
    if (rawVals) CFRelease(rawVals);
    if (outTimedOut) *outTimedOut = true;
    return false;
  }
  if (err != kAXErrorSuccess || !rawVals) return false;
  NSArray* vals = CFBridgingRelease(rawVals);
  auto safeAt = [&](NSUInteger idx) -> id {
    if (idx >= vals.count) return nil;
    id v = vals[idx];
    if (!v || v == (id)kCFNull) return nil;
    CFTypeRef ref = (__bridge CFTypeRef)v;
    if (CFGetTypeID(ref) == AXValueGetTypeID() &&
        AXValueGetType(static_cast<AXValueRef>(ref)) == kAXValueAXErrorType) {
      return nil;
    }
    return v;
  };
  CGRect f = CGRectZero;
  if (!ExtractAxFrame(safeAt(0), safeAt(1), &f) || f.size.width <= 0 || f.size.height <= 0) {
    return false;
  }
  *outFrame = f;
  if (outTitle) *outTitle = SanitizeInlineText(safeAt(2), 160);
  return true;
}

bool WindowSelectionIsAmbiguous(NSArray* arr, pid_t activePid) {
  if (activePid <= 0 || !arr || arr.count == 0) return false;
  int interactiveCount = 0;
  int normalCount = 0;
  int elevatedCount = 0;
  int nonInteractiveCount = 0;
  bool firstSet = false;
  bool firstIsNormal = false;
  bool firstIsUniqueModal = false;
  bool firstHasTitle = false;
  bool anyNormalHasTitle = false;

  for (NSDictionary* entry in arr) {
    NSNumber* pidNum = entry[(id)kCGWindowOwnerPID];
    if (!pidNum || pidNum.intValue != activePid) continue;
    NSNumber* layer = entry[(id)kCGWindowLayer];
    int lv = layer ? layer.intValue : -1;
    if (lv < 0 || lv == 20 || lv == 24 || lv == 25) continue;
    NSNumber* alpha = entry[(id)kCGWindowAlpha];
    if (alpha && alpha.doubleValue <= 0.01) continue;
    NSDictionary* boundsDict = entry[(id)kCGWindowBounds];
    CGRect bounds = CGRectZero;
    if (!boundsDict ||
        !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &bounds)) {
      continue;
    }
    if (bounds.size.width <= 0 || bounds.size.height <= 0) continue;

    if (!IsInteractiveAppWindowLayer(lv)) {
      nonInteractiveCount++;
      continue;
    }
    interactiveCount++;
    NSString* cgTitle = SanitizeInlineText(entry[(id)kCGWindowName], 160);
    bool hasTitle = cgTitle.length > 0;
    if (!firstSet) {
      firstSet = true;
      firstIsNormal = (lv == 0);
      firstIsUniqueModal = (lv == 8);
      firstHasTitle = hasTitle;
    }
    if (lv == 0) {
      normalCount++;
      if (hasTitle) anyNormalHasTitle = true;
    } else {
      elevatedCount++;
    }
  }

  if (interactiveCount == 0 && nonInteractiveCount == 0) return false;
  if (nonInteractiveCount > 0) return true;
  if (interactiveCount == 1) return false;
  if (elevatedCount == 0 && firstIsNormal && (firstHasTitle || !anyNormalHasTitle)) return false;
  if (elevatedCount == 1 && firstIsUniqueModal) return false;
  return true;
}

bool QueryFrontWindowInfo(FrontWindowInfo* out,
                          std::chrono::steady_clock::time_point deadline,
                          bool* outTimedOut) {
  if (outTimedOut) *outTimedOut = false;
  NSRunningApplication* activeApp = [NSWorkspace sharedWorkspace].frontmostApplication;
  if (!activeApp || activeApp.processIdentifier <= 0) return false;
  pid_t activePid = activeApp.processIdentifier;
  out->pid = activePid;
  out->app_name = activeApp.localizedName.length > 0 ? activeApp.localizedName
                                                     : activeApp.bundleIdentifier;
  out->bundle_id = activeApp.bundleIdentifier.length > 0 ? activeApp.bundleIdentifier : nil;
  out->window_id = 0;
  out->window_title = nil;

  // Always query CGWindowList first so normal and unique modal windows complete without AX IPC.
  CFArrayRef list = CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
      kCGNullWindowID);
  if (!list) {
    return out->app_name.length > 0;
  }
  NSArray* arr = CFBridgingRelease(list);
  BOOL hasFocusedRect = NO;
  CGRect focusedRect = CGRectZero;
  NSString* focusedTitle = nil;
  if (WindowSelectionIsAmbiguous(arr, activePid)) {
    bool axTimedOut = false;
    hasFocusedRect = QueryAxFocusedWindowHint(activePid, deadline, &focusedRect, &focusedTitle, &axTimedOut);
    if (axTimedOut) {
      if (outTimedOut) *outTimedOut = true;
      return false;
    }
  }
  if (hasFocusedRect) {
    NSDictionary* fallbackMatch = nil;
    for (NSDictionary* entry in arr) {
      NSNumber* pidNum = entry[(id)kCGWindowOwnerPID];
      if (!pidNum || pidNum.intValue != activePid) continue;
      NSNumber* layer = entry[(id)kCGWindowLayer];
      int lv = layer ? layer.intValue : -1;
      if (lv < 0 || lv == 20 || lv == 24 || lv == 25) continue;
      NSNumber* alpha = entry[(id)kCGWindowAlpha];
      if (alpha && alpha.doubleValue <= 0.01) continue;
      NSDictionary* boundsDict = entry[(id)kCGWindowBounds];
      CGRect bounds = CGRectZero;
      if (!boundsDict ||
          !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &bounds)) {
        continue;
      }
      if (bounds.size.width <= 0 || bounds.size.height <= 0) continue;
      if (!BoundsMatchFocusedWindow(bounds, focusedRect)) continue;
      NSString* cgTitle = SanitizeInlineText(entry[(id)kCGWindowName], 160);
      if (focusedTitle.length > 0 && cgTitle.length > 0 && [cgTitle isEqualToString:focusedTitle]) {
        fallbackMatch = entry;
        break;
      }
      if (!fallbackMatch) fallbackMatch = entry;
    }
    if (fallbackMatch) {
      NSString* owner = fallbackMatch[(id)kCGWindowOwnerName];
      if ([owner isKindOfClass:[NSString class]] && owner.length > 0) {
        out->app_name = owner;
      }
      NSNumber* widNum = fallbackMatch[(id)kCGWindowNumber];
      out->window_id = (widNum && widNum.longLongValue > 0)
                           ? static_cast<uint32_t>(widNum.unsignedIntValue)
                           : 0;
      NSString* cgTitle = SanitizeInlineText(fallbackMatch[(id)kCGWindowName], 160);
      out->window_title = cgTitle.length > 0 ? cgTitle : focusedTitle;
      return true;
    }
    if (focusedTitle.length > 0) {
      out->window_title = focusedTitle;
    }
    return out->app_name.length > 0;
  }

  for (NSDictionary* entry in arr) {
    NSNumber* pidNum = entry[(id)kCGWindowOwnerPID];
    if (!pidNum || pidNum.intValue != activePid) continue;
    NSNumber* layer = entry[(id)kCGWindowLayer];
    if (!layer || !IsInteractiveAppWindowLayer(layer.intValue)) continue;
    NSNumber* alpha = entry[(id)kCGWindowAlpha];
    if (alpha && alpha.doubleValue <= 0.01) continue;
    NSDictionary* boundsDict = entry[(id)kCGWindowBounds];
    CGRect bounds = CGRectZero;
    if (!boundsDict ||
        !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &bounds)) {
      continue;
    }
    if (bounds.size.width <= 0 || bounds.size.height <= 0) continue;
    NSString* owner = entry[(id)kCGWindowOwnerName];
    if ([owner isKindOfClass:[NSString class]] && owner.length > 0) {
      out->app_name = owner;
    }
    NSNumber* widNum = entry[(id)kCGWindowNumber];
    NSString* title = entry[(id)kCGWindowName];
    out->window_id = (widNum && widNum.longLongValue > 0)
                         ? static_cast<uint32_t>(widNum.unsignedIntValue)
                         : 0;
    if ([title isKindOfClass:[NSString class]]) {
      NSString* trimmed =
          [title stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
      if (trimmed.length > 0) out->window_title = trimmed;
    }
    return true;
  }
  return out->app_name.length > 0;
}

pid_t ResolveTargetAppPid(NSString* targetApp,
                          NSString** resolvedAppName,
                          std::chrono::steady_clock::time_point deadline) {
  CFArrayRef list = CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
      kCGNullWindowID);
  NSArray* arr = list ? CFBridgingRelease(list) : @[];
  if (!targetApp.length) {
    FrontWindowInfo front;
    bool timedOut = false;
    if (QueryFrontWindowInfo(&front, deadline, &timedOut) && front.pid > 0) {
      if (resolvedAppName) *resolvedAppName = front.app_name;
      return front.pid;
    }
    return 0;
  }
  if ([targetApp containsString:@"."]) {
    NSArray<NSRunningApplication*>* apps =
        [NSRunningApplication runningApplicationsWithBundleIdentifier:targetApp];
    if (apps.count > 0 && apps.firstObject.processIdentifier > 0) {
      if (resolvedAppName) {
        *resolvedAppName = apps.firstObject.localizedName ?: targetApp;
      }
      return apps.firstObject.processIdentifier;
    }
  }
  for (NSDictionary* entry in arr) {
    NSNumber* layer = entry[(id)kCGWindowLayer];
    if (!layer || !IsInteractiveAppWindowLayer(layer.intValue)) continue;
    NSDictionary* boundsDict = entry[(id)kCGWindowBounds];
    CGRect bounds = CGRectZero;
    if (!boundsDict ||
        !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &bounds)) {
      continue;
    }
    if (bounds.size.width <= 0 || bounds.size.height <= 0) continue;
    NSString* owner = entry[(id)kCGWindowOwnerName];
    NSNumber* pidNum = entry[(id)kCGWindowOwnerPID];
    if ([owner isKindOfClass:[NSString class]] && pidNum && pidNum.intValue > 0 &&
        AppMatchesTarget(owner, targetApp)) {
      if (resolvedAppName) *resolvedAppName = owner;
      return pidNum.intValue;
    }
  }
  for (NSRunningApplication* ra in [NSWorkspace sharedWorkspace].runningApplications) {
    if (ra.processIdentifier <= 0) continue;
    if (AppMatchesTarget(ra.localizedName, targetApp) ||
        AppMatchesTarget(ra.bundleIdentifier, targetApp)) {
      if (resolvedAppName) *resolvedAppName = ra.localizedName ?: targetApp;
      return ra.processIdentifier;
    }
  }
  return 0;
}

bool PointHitsExpectedPidWindow(CGPoint pt, pid_t expectedPid) {
  if (expectedPid <= 0) return false;
  CFArrayRef list = CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
      kCGNullWindowID);
  if (!list) return false;
  NSArray* arr = CFBridgingRelease(list);
  return CheckPointHitsExpectedPid(arr, pt, expectedPid, QueryMacosHitTestWindow);
}

NSString* SanitizeInlineText(NSString* raw, NSUInteger maxLen) {
  if (![raw isKindOfClass:[NSString class]] || raw.length == 0) return nil;
  NSString* single = [[raw componentsSeparatedByCharactersInSet:
                               [NSCharacterSet newlineCharacterSet]]
      componentsJoinedByString:@" "];
  NSString* trimmed =
      [single stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
  if (trimmed.length == 0) return nil;
  if (trimmed.length > maxLen) {
    return [[trimmed substringToIndex:maxLen] stringByAppendingString:@"..."];
  }
  return trimmed;
}

NSString* ShortAxRole(NSString* raw) {
  if (![raw isKindOfClass:[NSString class]] || raw.length == 0) return @"element";
  if ([raw hasPrefix:@"AX"] && raw.length > 2) {
    NSString* sub = [raw substringFromIndex:2];
    NSString* first = [[sub substringToIndex:1] lowercaseString];
    return [first stringByAppendingString:[sub substringFromIndex:1]];
  }
  return raw;
}

id CopyAxAttrWithError(AXUIElementRef el, CFStringRef attr, AXError* outErr) {
  CFTypeRef val = nullptr;
  AXError err = AXUIElementCopyAttributeValue(el, attr, &val);
  if (outErr) *outErr = err;
  if (err != kAXErrorSuccess || !val) {
    return nil;
  }
  return CFBridgingRelease(val);
}

id CopyAxAttr(AXUIElementRef el, CFStringRef attr) {
  return CopyAxAttrWithError(el, attr, nullptr);
}

struct AxDisabledClassification {
  bool is_target_app_disabled = false;
  bool proc_path_unavailable = false;
};

AxDisabledClassification ClassifyAxApiDisabledWithTrust(bool processTrusted, bool procPathAvailable) {
  if (!processTrusted) {
    return {false, false};
  }
  return {true, !procPathAvailable};
}

bool IsProcPathAvailable(pid_t pid) {
  if (pid <= 0) return false;
  char pathBuf[PROC_PIDPATHINFO_MAXSIZE];
  std::memset(pathBuf, 0, sizeof(pathBuf));
  return proc_pidpath(pid, pathBuf, sizeof(pathBuf)) > 0 && pathBuf[0] != '\0';
}

struct SelectedScreenshotWindow {
  uint32_t window_id = 0;
  CGRect bounds = CGRectZero;
  NSString* title = nil;
};

SelectedScreenshotWindow SelectLargestInteractiveWindowForPid(
    NSArray* arr,
    pid_t targetPid,
    bool hasFocusedHint,
    CGRect focusedFrame) {
  SelectedScreenshotWindow best{};
  double bestArea = -1.0;
  if (targetPid <= 0 || !arr || arr.count == 0) return best;

  SelectedScreenshotWindow focusedMatch{};
  bool hasFocusedMatch = false;

  for (id entryObj in arr) {
    if (![entryObj isKindOfClass:[NSDictionary class]]) continue;
    NSDictionary* entry = (NSDictionary*)entryObj;
    NSNumber* pidNum = entry[(id)kCGWindowOwnerPID];
    if (!pidNum || pidNum.intValue != targetPid) continue;
    NSNumber* layer = entry[(id)kCGWindowLayer];
    if (!layer || !IsInteractiveAppWindowLayer(layer.intValue)) continue;
    NSNumber* alpha = entry[(id)kCGWindowAlpha];
    if (alpha && alpha.doubleValue <= 0.01) continue;
    NSNumber* winIdNum = entry[(id)kCGWindowNumber];
    uint32_t wid = winIdNum ? winIdNum.unsignedIntValue : 0;
    if (wid == 0) continue;
    NSDictionary* boundsDict = entry[(id)kCGWindowBounds];
    CGRect bounds = CGRectZero;
    if (!boundsDict ||
        !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &bounds)) {
      continue;
    }
    if (bounds.size.width <= 0.0 || bounds.size.height <= 0.0) continue;
    NSString* title = SanitizeInlineText(entry[(id)kCGWindowName], 160);
    if (hasFocusedHint && !hasFocusedMatch &&
        focusedFrame.size.width > 0.0 && focusedFrame.size.height > 0.0 &&
        BoundsMatchFocusedWindow(bounds, focusedFrame)) {
      focusedMatch = {wid, bounds, title};
      hasFocusedMatch = true;
    }
    double area = bounds.size.width * bounds.size.height;
    if (area > bestArea) {
      bestArea = area;
      best = {wid, bounds, title};
    }
  }
  if (hasFocusedMatch) return focusedMatch;
  return best;
}

uint32_t FindLargestVisibleWindowIdForPid(pid_t pid) {
  if (pid <= 0) return 0;
  CFArrayRef list = CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
      kCGNullWindowID);
  NSArray* arr = list ? CFBridgingRelease(list) : @[];
  return SelectLargestInteractiveWindowForPid(arr, pid, false, CGRectZero).window_id;
}

NSDictionary* BuildAxDisabledResponseForTarget(
    id reqId,
    NSString* appName,
    NSString* bundleId,
    pid_t pid,
    uint32_t windowId) {
  bool trusted = AXIsProcessTrusted();
  bool procPathAvailable = IsProcPathAvailable(pid);
  AxDisabledClassification cls = ClassifyAxApiDisabledWithTrust(trusted, procPathAvailable);
  if (!cls.is_target_app_disabled) {
    return @{
      @"id" : reqId ?: @(0),
      @"ok" : @(false),
      @"code" : @"macos_ax_untrusted",
    };
  }
  NSString* label = appName.length > 0 ? appName : (bundleId.length > 0 ? bundleId : @"target app");
  NSString* winSuffix = windowId > 0 ? [NSString stringWithFormat:@", windowId=%u", windowId] : @"";
  NSString* detail = cls.proc_path_unavailable
      ? [NSString stringWithFormat:
            @"macos_target_app_ax_disabled: Accessibility permission is granted, but target app '%@' (pid=%d%@) returned kAXErrorAPIDisabled (-25211) and its running executable path is unavailable (likely auto-updated on disk while running). Restart the app, use browser_* CDP for Chrome/Edge, or use screenshot + coordinate actions.",
            label, pid, winSuffix]
      : [NSString stringWithFormat:
            @"macos_target_app_ax_disabled: Accessibility permission is granted, but target app '%@' (pid=%d%@) returned kAXErrorAPIDisabled (-25211) (likely app/tccd mismatch after on-disk update or Secure Input active). Restart the app, use browser_* CDP for Chrome/Edge, or use screenshot + coordinate actions.",
            label, pid, winSuffix];
  NSMutableDictionary* resp = [NSMutableDictionary dictionaryWithDictionary:@{
    @"id" : reqId ?: @(0),
    @"ok" : @(false),
    @"code" : @"macos_target_app_ax_disabled",
    @"detail" : detail,
    @"procPathUnavailable" : @(cls.proc_path_unavailable),
  }];
  if (appName.length > 0) resp[@"app"] = appName;
  if (bundleId.length > 0) resp[@"appId"] = bundleId;
  if (pid > 0) resp[@"pid"] = @(pid);
  if (windowId > 0) resp[@"windowId"] = @(windowId);
  return resp;
}

bool ExtractAxFrame(id posVal, id sizeVal, CGRect* outRect) {
  if (!posVal || !sizeVal) return false;
  CFTypeRef posRef = (__bridge CFTypeRef)posVal;
  CFTypeRef sizeRef = (__bridge CFTypeRef)sizeVal;
  if (CFGetTypeID(posRef) != AXValueGetTypeID() || CFGetTypeID(sizeRef) != AXValueGetTypeID()) {
    return false;
  }
  CGPoint pt = CGPointZero;
  CGSize sz = CGSizeZero;
  if (!AXValueGetValue(static_cast<AXValueRef>(posRef), kAXValueTypeCGPoint, &pt) ||
      !AXValueGetValue(static_cast<AXValueRef>(sizeRef), kAXValueTypeCGSize, &sz)) {
    return false;
  }
  if (!std::isfinite(pt.x) || !std::isfinite(pt.y) || !std::isfinite(sz.width) ||
      !std::isfinite(sz.height)) {
    return false;
  }
  *outRect = CGRectMake(pt.x, pt.y, sz.width, sz.height);
  return true;
}

void WriteJsonLine(NSDictionary* dict) {
  NSError* err = nil;
  NSData* data = [NSJSONSerialization dataWithJSONObject:dict options:0 error:&err];
  if (!data || err) {
    std::cout << "{\"ok\":false,\"code\":\"json_serialize_failed\"}\n" << std::flush;
    return;
  }
  std::string out(static_cast<const char*>(data.bytes), data.length);
  std::cout << out << "\n" << std::flush;
}

void HandleForeground(NSDictionary* req) {
  id reqId = req[@"id"] ?: @(0);
  int64_t timeoutMs = [req[@"timeoutMs"] respondsToSelector:@selector(longLongValue)]
                          ? [req[@"timeoutMs"] longLongValue]
                          : 5000;
  if (timeoutMs <= 0) timeoutMs = 5000;
  auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
  FrontWindowInfo front;
  bool timedOut = false;
  if (!QueryFrontWindowInfo(&front, deadline, &timedOut)) {
    if (timedOut) {
      WriteJsonLine(@{
        @"id" : reqId,
        @"ok" : @(false),
        @"code" : @"deadline_exceeded",
        @"timedOut" : @(true),
      });
      return;
    }
    WriteJsonLine(@{
      @"id" : reqId,
      @"ok" : @(true),
      @"found" : @(false),
    });
    return;
  }
  NSMutableDictionary* resp = [NSMutableDictionary dictionaryWithDictionary:@{
    @"id" : reqId,
    @"ok" : @(true),
    @"found" : @(true),
    @"app" : front.app_name ?: @"",
    @"pid" : @(front.pid),
    @"windowId" : @(front.window_id),
  }];
  if (front.bundle_id.length > 0) resp[@"appId"] = front.bundle_id;
  if (front.window_title.length > 0) resp[@"windowTitle"] = front.window_title;
  WriteJsonLine(resp);
}

void HandleListApps(id reqId) {
  NSRunningApplication* frontApp = [NSWorkspace sharedWorkspace].frontmostApplication;
  pid_t frontPid = frontApp ? frontApp.processIdentifier : 0;
  CFArrayRef list = CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
      kCGNullWindowID);
  NSArray* arr = list ? CFBridgingRelease(list) : @[];
  NSMutableArray<NSString*>* lines = [NSMutableArray array];
  NSMutableSet<NSNumber*>* seenPids = [NSMutableSet set];
  BOOL hasFrontWin = NO;
  for (NSDictionary* entry in arr) {
    NSNumber* layer = entry[(id)kCGWindowLayer];
    if (!layer || !IsInteractiveAppWindowLayer(layer.intValue)) continue;
    NSNumber* alpha = entry[(id)kCGWindowAlpha];
    if (alpha && alpha.doubleValue <= 0.01) continue;
    NSDictionary* boundsDict = entry[(id)kCGWindowBounds];
    CGRect bounds = CGRectZero;
    if (!boundsDict ||
        !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &bounds)) {
      continue;
    }
    if (bounds.size.width <= 0 || bounds.size.height <= 0) continue;
    NSString* owner = entry[(id)kCGWindowOwnerName];
    if (![owner isKindOfClass:[NSString class]] || owner.length == 0) continue;
    NSNumber* pidNum = entry[(id)kCGWindowOwnerPID];
    pid_t pid = pidNum ? pidNum.intValue : 0;
    if (pid > 0 && ![seenPids containsObject:@(pid)]) {
      [seenPids addObject:@(pid)];
    } else if (pid > 0) {
      continue;
    }
    NSString* bid = BundleIdForPid(pid);
    NSString* title = SanitizeInlineText(entry[(id)kCGWindowName], 120);
    NSNumber* widNum = entry[(id)kCGWindowNumber];
    NSMutableArray<NSString*>* meta = [NSMutableArray array];
    BOOL isFront = (frontPid > 0 && pid == frontPid);
    if (isFront) hasFrontWin = YES;
    [meta addObject:isFront ? @"frontmost" : @"running"];
    if (pid > 0) [meta addObject:[NSString stringWithFormat:@"pid=%d", pid]];
    if (widNum) [meta addObject:[NSString stringWithFormat:@"wid=%u", widNum.unsignedIntValue]];
    if (title.length > 0) [meta addObject:[NSString stringWithFormat:@"window=%@", title]];
    NSString* left = bid.length > 0 ? [NSString stringWithFormat:@"%@ \u2014 %@", owner, bid] : owner;
    NSString* formatted = [NSString stringWithFormat:@"%@ (%@)", left, [meta componentsJoinedByString:@", "]];
    if (isFront) {
      [lines insertObject:formatted atIndex:0];
    } else {
      [lines addObject:formatted];
    }
  }
  for (NSRunningApplication* ra in [NSWorkspace sharedWorkspace].runningApplications) {
    if (ra.activationPolicy != NSApplicationActivationPolicyRegular) continue;
    if (ra.processIdentifier <= 0 || [seenPids containsObject:@(ra.processIdentifier)]) continue;
    NSString* name = ra.localizedName ?: ra.bundleIdentifier;
    if (!name.length) continue;
    NSString* left = ra.bundleIdentifier.length > 0
                         ? [NSString stringWithFormat:@"%@ \u2014 %@", name, ra.bundleIdentifier]
                         : name;
    BOOL isFront = (!hasFrontWin && frontPid > 0 && ra.processIdentifier == frontPid);
    NSString* flag = isFront ? @"frontmost" : @"running";
    NSString* formatted = [NSString stringWithFormat:@"%@ (%@, pid=%d)", left, flag, ra.processIdentifier];
    if (isFront) {
      [lines insertObject:formatted atIndex:0];
    } else {
      [lines addObject:formatted];
    }
  }
  if (lines.count == 0) {
    WriteJsonLine(@{
      @"id" : reqId ?: @(0),
      @"ok" : @(false),
      @"code" : @"no_apps_found",
    });
    return;
  }
  WriteJsonLine(@{
    @"id" : reqId ?: @(0),
    @"ok" : @(true),
    @"text" : [lines componentsJoinedByString:@"\n"],
  });
}

std::chrono::steady_clock::time_point ComputeRequestDeadline(
    NSDictionary* req,
    int64_t defaultTimeoutMs);

void HandleAxTree(
    NSDictionary* req,
    std::vector<CachedSnapshot>& snapshots,
    uint64_t& nextGeneration) {
  id reqId = req[@"id"] ?: @(0);
  if (!AXIsProcessTrusted()) {
    WriteJsonLine(@{
      @"id" : reqId,
      @"ok" : @(false),
      @"code" : @"macos_ax_untrusted",
    });
    return;
  }
  NSString* reqApp = [req[@"app"] isKindOfClass:[NSString class]] ? req[@"app"] : nil;
  NSString* resolvedApp = reqApp;
  auto deadline = ComputeRequestDeadline(req, 5000);

  pid_t pid = ResolveTargetAppPid(reqApp, &resolvedApp, deadline);
  if (pid <= 0) {
    WriteJsonLine(@{
      @"id" : reqId,
      @"ok" : @(false),
      @"code" : @"window_not_found",
    });
    return;
  }

  int maxNodes = [req[@"maxNodes"] respondsToSelector:@selector(intValue)]
                     ? [req[@"maxNodes"] intValue]
                     : kDefaultMaxNodes;
  maxNodes = std::clamp(maxNodes, 1, kMaxAllowedNodes);
  int maxDepth = [req[@"maxDepth"] respondsToSelector:@selector(intValue)]
                     ? [req[@"maxDepth"] intValue]
                     : kDefaultMaxDepth;
  maxDepth = std::clamp(maxDepth, 1, kMaxAllowedDepth);

  AXUIElementRef rawAppAx = AXUIElementCreateApplication(pid);
  if (!rawAppAx) {
    WriteJsonLine(@{
      @"id" : reqId,
      @"ok" : @(false),
      @"code" : @"ax_app_create_failed",
    });
    return;
  }
  id appAxObj = CFBridgingRelease(rawAppAx);
  AXUIElementRef appAx = (__bridge AXUIElementRef)appAxObj;
  auto remTimeoutSec = [&]() -> float {
    auto remMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                     deadline - std::chrono::steady_clock::now())
                     .count();
    if (remMs <= 0) return 0.01f;
    return std::clamp(static_cast<float>(remMs) / 1000.0f, 0.02f, 1.5f);
  };
  AXUIElementSetMessagingTimeout(appAx, remTimeoutSec());
  NSArray* appAttrs = @[
    (__bridge id)kAXFocusedWindowAttribute,
    (__bridge id)kAXFocusedUIElementAttribute,
    (__bridge id)kAXMainWindowAttribute,
    (__bridge id)kAXWindowsAttribute,
    (__bridge id)kAXMenuBarAttribute,
    (__bridge id)kAXExtrasMenuBarAttribute,
    (__bridge id)kAXChildrenAttribute,
  ];
  CFArrayRef rawAppVals = nullptr;
  AXError appValsErr = AXUIElementCopyMultipleAttributeValues(
      appAx, (__bridge CFArrayRef)appAttrs, 0, &rawAppVals);
  if (std::chrono::steady_clock::now() >= deadline) {
    if (rawAppVals) CFRelease(rawAppVals);
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"deadline_exceeded", @"timedOut" : @(true)});
    return;
  }
  if (appValsErr == kAXErrorAPIDisabled) {
    if (rawAppVals) CFRelease(rawAppVals);
    NSString* bundleId = BundleIdForPid(pid);
    uint32_t winId = FindLargestVisibleWindowIdForPid(pid);
    WriteJsonLine(BuildAxDisabledResponseForTarget(reqId, resolvedApp, bundleId, pid, winId));
    return;
  }
  NSArray* appVals = (appValsErr == kAXErrorSuccess && rawAppVals)
                         ? CFBridgingRelease(rawAppVals)
                         : nil;
  auto appSafeAt = [&](NSUInteger idx) -> id {
    if (!appVals || idx >= appVals.count) return nil;
    id v = appVals[idx];
    if (!v || v == (id)kCFNull) return nil;
    CFTypeRef ref = (__bridge CFTypeRef)v;
    if (CFGetTypeID(ref) == AXValueGetTypeID() &&
        AXValueGetType(static_cast<AXValueRef>(ref)) == kAXValueAXErrorType) {
      return nil;
    }
    return v;
  };
  id focusedWindow = appSafeAt(0);
  id focusedEl = appSafeAt(1);
  id mainWindow = appSafeAt(2);
  id allWindowsObj = appSafeAt(3);
  id appMenuBar = appSafeAt(4);
  id appExtrasMenuBar = appSafeAt(5);
  id appChildrenObj = appSafeAt(6);

  auto isModalOrDialogWindow = [&](id winObj, BOOL fromSheets) -> BOOL {
    if (fromSheets) return YES;
    if (!winObj || std::chrono::steady_clock::now() >= deadline) return NO;
    AXUIElementRef winAx = (__bridge AXUIElementRef)winObj;
    AXUIElementSetMessagingTimeout(winAx, remTimeoutSec());
    NSArray* winMetaAttrs = @[
      (__bridge id)kAXModalAttribute,
      (__bridge id)kAXSubroleAttribute,
      (__bridge id)kAXRoleAttribute,
    ];
    CFArrayRef rawMeta = nullptr;
    AXError err = AXUIElementCopyMultipleAttributeValues(
        winAx, (__bridge CFArrayRef)winMetaAttrs, 0, &rawMeta);
    if (std::chrono::steady_clock::now() >= deadline) {
      if (rawMeta) CFRelease(rawMeta);
      return NO;
    }
    if (err != kAXErrorSuccess || !rawMeta) return NO;
    NSArray* meta = CFBridgingRelease(rawMeta);
    auto metaAt = [&](NSUInteger idx) -> id {
      if (idx >= meta.count) return nil;
      id v = meta[idx];
      if (!v || v == (id)kCFNull) return nil;
      CFTypeRef ref = (__bridge CFTypeRef)v;
      if (CFGetTypeID(ref) == AXValueGetTypeID() &&
          AXValueGetType(static_cast<AXValueRef>(ref)) == kAXValueAXErrorType) {
        return nil;
      }
      return v;
    };
    id modalVal = metaAt(0);
    if ([modalVal isKindOfClass:[NSNumber class]] && [(NSNumber*)modalVal boolValue]) {
      return YES;
    }
    id subroleVal = metaAt(1);
    if ([subroleVal isKindOfClass:[NSString class]]) {
      NSString* sr = (NSString*)subroleVal;
      if ([sr isEqualToString:@"AXDialog"] ||
          [sr isEqualToString:@"AXSheet"] ||
          [sr isEqualToString:@"AXSystemDialog"]) {
        return YES;
      }
    }
    id roleVal = metaAt(2);
    if ([roleVal isKindOfClass:[NSString class]]) {
      NSString* role = (NSString*)roleVal;
      if ([role isEqualToString:@"AXDialog"] || [role isEqualToString:@"AXSheet"]) {
        return YES;
      }
    }
    return NO;
  };

  NSMutableArray* candidateWindows = [NSMutableArray array];
  NSMutableArray<NSNumber*>* candidateFromSheets = [NSMutableArray array];
  NSMutableArray<NSNumber*>* candidatePriorityHints = [NSMutableArray array];
  auto appendCandidate = [&](id winObj, BOOL fromSheets, int baseTier) {
    if (!winObj) return;
    for (NSUInteger i = 0; i < candidateWindows.count; ++i) {
      if (CFEqual((__bridge CFTypeRef)candidateWindows[i], (__bridge CFTypeRef)winObj)) {
        if (fromSheets) candidateFromSheets[i] = @(YES);
        if (baseTier < candidatePriorityHints[i].intValue) {
          candidatePriorityHints[i] = @(baseTier);
        }
        return;
      }
    }
    [candidateWindows addObject:winObj];
    [candidateFromSheets addObject:@(fromSheets)];
    [candidatePriorityHints addObject:@(baseTier)];
  };
  auto appendSheetsOf = [&](id winObj) {
    if (!winObj || std::chrono::steady_clock::now() >= deadline) return;
    AXUIElementRef winAx = (__bridge AXUIElementRef)winObj;
    AXUIElementSetMessagingTimeout(winAx, remTimeoutSec());
    id sheets = CopyAxAttr(winAx, CFSTR("AXSheets"));
    if ([sheets isKindOfClass:[NSArray class]]) {
      for (id s in (NSArray*)sheets) {
        appendCandidate(s, YES, 0);
      }
    }
  };

  if (focusedWindow) {
    appendSheetsOf(focusedWindow);
    appendCandidate(focusedWindow, NO, 1);
  }
  if (mainWindow) {
    appendSheetsOf(mainWindow);
    appendCandidate(mainWindow, NO, 2);
  }
  if ([allWindowsObj isKindOfClass:[NSArray class]]) {
    for (id w in (NSArray*)allWindowsObj) {
      appendSheetsOf(w);
      appendCandidate(w, NO, 3);
    }
  }
  // Also inspect a bounded slice of direct AXApplication children so app-level
  // dialogs/sheets exposed outside AXWindows are discovered even when normal windows exist.
  if ([appChildrenObj isKindOfClass:[NSArray class]]) {
    NSArray* appChildren = (NSArray*)appChildrenObj;
    NSUInteger limit = std::min<NSUInteger>(appChildren.count, 32);
    for (NSUInteger ci = 0; ci < limit && std::chrono::steady_clock::now() < deadline; ++ci) {
      id child = appChildren[ci];
      if (!child) continue;
      BOOL alreadyCandidate = NO;
      for (NSUInteger i = 0; i < candidateWindows.count; ++i) {
        if (CFEqual((__bridge CFTypeRef)candidateWindows[i], (__bridge CFTypeRef)child)) {
          alreadyCandidate = YES;
          break;
        }
      }
      if (alreadyCandidate) continue;
      AXUIElementRef cAx = (__bridge AXUIElementRef)child;
      AXUIElementSetMessagingTimeout(cAx, remTimeoutSec());
      id roleObj = CopyAxAttr(cAx, kAXRoleAttribute);
      if (![roleObj isKindOfClass:[NSString class]]) continue;
      NSString* role = (NSString*)roleObj;
      if ([role isEqualToString:@"AXMenuBar"] || [role isEqualToString:@"AXExtrasMenuBar"]) {
        continue;
      }
      if ([role isEqualToString:@"AXWindow"] ||
          [role isEqualToString:@"AXDialog"] ||
          [role isEqualToString:@"AXSheet"]) {
        appendSheetsOf(child);
        BOOL isModalRole =
            [role isEqualToString:@"AXDialog"] || [role isEqualToString:@"AXSheet"];
        appendCandidate(child, isModalRole, 3);
      }
    }
  }
  if (std::chrono::steady_clock::now() >= deadline) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"deadline_exceeded", @"timedOut" : @(true)});
    return;
  }

  NSMutableArray* modalRoots = [NSMutableArray array];
  NSMutableArray* focusedRoots = [NSMutableArray array];
  NSMutableArray* mainRoots = [NSMutableArray array];
  NSMutableArray* otherRoots = [NSMutableArray array];
  for (NSUInteger i = 0; i < candidateWindows.count; ++i) {
    id w = candidateWindows[i];
    BOOL fromSheets = candidateFromSheets[i].boolValue;
    int hint = candidatePriorityHints[i].intValue;
    if (isModalOrDialogWindow(w, fromSheets)) {
      [modalRoots addObject:w];
    } else if (hint == 1) {
      [focusedRoots addObject:w];
    } else if (hint == 2) {
      [mainRoots addObject:w];
    } else {
      [otherRoots addObject:w];
    }
    if (std::chrono::steady_clock::now() >= deadline) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"deadline_exceeded", @"timedOut" : @(true)});
      return;
    }
  }

  NSMutableArray* roots = [NSMutableArray array];
  [roots addObjectsFromArray:modalRoots];
  [roots addObjectsFromArray:focusedRoots];
  [roots addObjectsFromArray:mainRoots];
  [roots addObjectsFromArray:otherRoots];
  if (roots.count == 0) [roots addObject:appAxObj];

  NSString* winTitle = nil;
  NSArray* attrsWithChildren = @[
    (__bridge id)kAXRoleAttribute,
    (__bridge id)kAXTitleAttribute,
    (__bridge id)kAXDescriptionAttribute,
    (__bridge id)kAXValueAttribute,
    (__bridge id)kAXIdentifierAttribute,
    (__bridge id)kAXEnabledAttribute,
    (__bridge id)kAXPositionAttribute,
    (__bridge id)kAXSizeAttribute,
    (__bridge id)kAXChildrenAttribute,
    (__bridge id)kAXExpandedAttribute,
  ];
  CFArrayRef attrsWithChildrenRef = (__bridge CFArrayRef)attrsWithChildren;

  NSMutableArray* queueEls = [NSMutableArray array];
  NSMutableArray<NSNumber*>* queueDepths = [NSMutableArray array];
  NSMutableArray* pendingRootEls = [NSMutableArray array];
  NSMutableArray* deferredEls = [NSMutableArray array];
  NSMutableArray<NSNumber*>* deferredDepths = [NSMutableArray array];
  NSMutableSet* visited = [NSMutableSet set];
  for (id r in roots) {
    if (![visited containsObject:r]) {
      [visited addObject:r];
      if (queueEls.count == 0) {
        [queueEls addObject:r];
        [queueDepths addObject:@(0)];
      } else {
        [pendingRootEls addObject:r];
      }
    }
  }
  // Always enqueue application-level menu bars into the deferred queue so
  // expanded/visible menus stay reachable without crowding out dialogs/windows.
  if (appMenuBar && ![visited containsObject:appMenuBar]) {
    [visited addObject:appMenuBar];
    [deferredEls addObject:appMenuBar];
    [deferredDepths addObject:@(0)];
  }
  if (appExtrasMenuBar && ![visited containsObject:appExtrasMenuBar]) {
    [visited addObject:appExtrasMenuBar];
    [deferredEls addObject:appExtrasMenuBar];
    [deferredDepths addObject:@(0)];
  }

  NSMutableArray* capturedEls = [NSMutableArray array];
  NSMutableArray<NSString*>* nodeLines = [NSMutableArray array];
  size_t totalLineBytes = 0;
  size_t omittedCount = 0;
  NSInteger focusedIdx = -1;
  BOOL timedOut = NO;
  size_t qIdx = 0;
  size_t pIdx = 0;
  size_t dIdx = 0;

  while (true) {
    size_t remainingPrimary = (queueEls.count > qIdx) ? (queueEls.count - qIdx) : 0;
    size_t remainingPending = (pendingRootEls.count > pIdx) ? (pendingRootEls.count - pIdx) : 0;
    size_t remainingDeferred = (deferredEls.count > dIdx) ? (deferredEls.count - dIdx) : 0;
    if (remainingPrimary + remainingPending + remainingDeferred == 0) break;
    if (std::chrono::steady_clock::now() >= deadline) {
      timedOut = YES;
      omittedCount += remainingPrimary + remainingPending + remainingDeferred;
      break;
    }
    if (static_cast<int>(capturedEls.count) >= maxNodes) {
      omittedCount += remainingPrimary + remainingPending + remainingDeferred;
      break;
    }
    BOOL fromDeferred = NO;
    if (qIdx >= queueEls.count) {
      if (pIdx < pendingRootEls.count) {
        [queueEls addObject:pendingRootEls[pIdx++]];
        [queueDepths addObject:@(0)];
      } else if (dIdx < deferredEls.count) {
        fromDeferred = YES;
      } else {
        break;
      }
    }
    id elObj = fromDeferred ? deferredEls[dIdx] : queueEls[qIdx];
    int depth = fromDeferred ? deferredDepths[dIdx].intValue : queueDepths[qIdx].intValue;
    if (fromDeferred) {
      dIdx++;
    } else {
      qIdx++;
    }

    size_t primaryQueuedAfterPop = (queueEls.count > qIdx) ? (queueEls.count - qIdx) : 0;
    BOOL skipChildrenEnqueue = (depth >= maxDepth) ||
                               (static_cast<int>(capturedEls.count) + 1 +
                                static_cast<int>(fromDeferred ? (deferredEls.count - dIdx)
                                                              : primaryQueuedAfterPop)) >= maxNodes;
    AXUIElementRef el = (__bridge AXUIElementRef)elObj;
    AXUIElementSetMessagingTimeout(el, remTimeoutSec());
    CFArrayRef rawValues = nullptr;
    AXError axErr = AXUIElementCopyMultipleAttributeValues(el, attrsWithChildrenRef, 0, &rawValues);
    if (std::chrono::steady_clock::now() >= deadline) {
      if (rawValues) CFRelease(rawValues);
      timedOut = YES;
      break;
    }
    if (axErr != kAXErrorSuccess || !rawValues) {
      if (axErr == kAXErrorAPIDisabled) {
        NSString* bundleId = BundleIdForPid(pid);
        uint32_t winId = FindLargestVisibleWindowIdForPid(pid);
        WriteJsonLine(BuildAxDisabledResponseForTarget(reqId, resolvedApp, bundleId, pid, winId));
        return;
      }
      continue;
    }
    NSArray* vals = CFBridgingRelease(rawValues);
    auto safeAt = [&](NSUInteger idx) -> id {
      if (idx >= vals.count) return nil;
      id v = vals[idx];
      if (!v || v == (id)kCFNull) return nil;
      CFTypeRef ref = (__bridge CFTypeRef)v;
      if (CFGetTypeID(ref) == AXValueGetTypeID()) {
        AXValueType vt = AXValueGetType(static_cast<AXValueRef>(ref));
        if (vt == kAXValueAXErrorType) return nil;
      }
      return v;
    };

    id roleVal = safeAt(0);
    id titleVal = safeAt(1);
    id descVal = safeAt(2);
    id valVal = safeAt(3);
    id idVal = safeAt(4);
    id enabledVal = safeAt(5);
    id posVal = safeAt(6);
    id sizeVal = safeAt(7);
    id childrenVal = safeAt(8);
    id expandedVal = safeAt(9);

    if (focusedEl && focusedIdx < 0 && CFEqual((__bridge CFTypeRef)elObj, (__bridge CFTypeRef)focusedEl)) {
      focusedIdx = static_cast<NSInteger>(capturedEls.count);
    }

    NSString* rawRole = [roleVal isKindOfClass:[NSString class]] ? (NSString*)roleVal : @"";
    BOOL isMenuBarRole =
        [rawRole isEqualToString:@"AXMenuBar"] || [rawRole isEqualToString:@"AXExtrasMenuBar"];
    if (isMenuBarRole && !fromDeferred && queueEls.count > qIdx) {
      [deferredEls addObject:elObj];
      [deferredDepths addObject:@(depth)];
      continue;
    }

    NSString* roleStr = ShortAxRole(rawRole.length > 0 ? rawRole : nil);
    NSString* titleStr = SanitizeInlineText(titleVal, 100);
    if (!winTitle.length && capturedEls.count == 0) {
      winTitle = SanitizeInlineText(titleVal, 160);
    }
    NSString* descStr = SanitizeInlineText(descVal, 100);
    NSString* valueStr = [valVal isKindOfClass:[NSString class]]
                             ? SanitizeInlineText(valVal, 80)
                             : ([valVal isKindOfClass:[NSNumber class]]
                                    ? [(NSNumber*)valVal stringValue]
                                    : nil);
    NSString* identStr = SanitizeInlineText(idVal, 64);

    NSMutableString* line = [NSMutableString
        stringWithFormat:@"[%zu] %@", static_cast<size_t>(capturedEls.count), roleStr];
    if (titleStr.length > 0) [line appendFormat:@" \"%@\"", titleStr];
    if (descStr.length > 0 && ![descStr isEqualToString:titleStr]) {
      [line appendFormat:@" desc=\"%@\"", descStr];
    }
    if (valueStr.length > 0) [line appendFormat:@" val=\"%@\"", valueStr];
    if (identStr.length > 0) [line appendFormat:@" id=\"%@\"", identStr];
    if ([enabledVal isKindOfClass:[NSNumber class]] && ![(NSNumber*)enabledVal boolValue]) {
      [line appendString:@" disabled"];
    }
    CGRect frame = CGRectZero;
    BOOL hasFrame = ExtractAxFrame(posVal, sizeVal, &frame);
    if (hasFrame) {
      [line appendFormat:@" (%.0f,%.0f %.0fx%.0f)", frame.origin.x, frame.origin.y,
                         frame.size.width, frame.size.height];
    }

    size_t lineBytes = [line lengthOfBytesUsingEncoding:NSUTF8StringEncoding] + 1;
    if (totalLineBytes + lineBytes + 256 > kMaxTextBytes) {
      size_t remAfter = ((queueEls.count > qIdx) ? (queueEls.count - qIdx) : 0) +
                        ((pendingRootEls.count > pIdx) ? (pendingRootEls.count - pIdx) : 0) +
                        ((deferredEls.count > dIdx) ? (deferredEls.count - dIdx) : 0);
      omittedCount += 1 + remAfter;
      break;
    }

    [capturedEls addObject:elObj];
    [nodeLines addObject:line];
    totalLineBytes += lineBytes;

    BOOL isExpanded = [expandedVal isKindOfClass:[NSNumber class]] && [(NSNumber*)expandedVal boolValue];
    BOOL isMenuRole = [rawRole isEqualToString:@"AXMenu"] || [rawRole isEqualToString:@"AXMenuItem"];
    BOOL skipCollapsedMenuChildren =
        isMenuRole && !isExpanded && hasFrame && (frame.size.width <= 0 || frame.size.height <= 0);

    if ([childrenVal isKindOfClass:[NSArray class]]) {
      NSArray* children = (NSArray*)childrenVal;
      if (skipCollapsedMenuChildren) {
        omittedCount += children.count;
      } else if (skipChildrenEnqueue) {
        omittedCount += children.count;
      } else {
        for (id child in children) {
          if (![visited containsObject:child]) {
            [visited addObject:child];
            if (isMenuBarRole || fromDeferred) {
              [deferredEls addObject:child];
              [deferredDepths addObject:@(depth + 1)];
            } else {
              [queueEls addObject:child];
              [queueDepths addObject:@(depth + 1)];
            }
          }
        }
      }
    }
  }

  if (timedOut) {
    WriteJsonLine(@{
      @"id" : reqId,
      @"ok" : @(false),
      @"code" : @"deadline_exceeded",
      @"timedOut" : @(true),
    });
    return;
  }
  if (capturedEls.count == 0) {
    WriteJsonLine(@{
      @"id" : reqId,
      @"ok" : @(false),
      @"code" : @"ax_root_unreadable",
    });
    return;
  }

  nextGeneration++;
  uint64_t gen = nextGeneration;
  uint64_t startSec = 0;
  int64_t startUsec = 0;
  (void)ProcessStartTime(pid, &startSec, &startUsec);

  std::string appKey = resolvedApp.UTF8String ? resolvedApp.UTF8String : "";
  for (auto& c : appKey) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  if (snapshots.size() >= kMaxSnapshots) {
    snapshots.erase(snapshots.begin());
  }
  snapshots.push_back(CachedSnapshot{
      .generation = gen,
      .pid = pid,
      .start_sec = startSec,
      .start_usec = startUsec,
      .app_key = appKey,
      .elements = [capturedEls copy],
  });

  if (!winTitle.length) {
    FrontWindowInfo front;
    bool frontTimedOut = false;
    if (QueryFrontWindowInfo(&front, deadline, &frontTimedOut) && front.pid == pid &&
        front.window_title.length > 0) {
      winTitle = front.window_title;
    }
  }

  NSString* resolvedBundleId = BundleIdForPid(pid);
  NSMutableArray<NSString*>* outputLines = [NSMutableArray array];
  [outputLines addObject:[NSString stringWithFormat:@"App: %@ (pid %d)", resolvedApp ?: @"Unknown", pid]];
  if (winTitle.length > 0) {
    [outputLines addObject:[NSString stringWithFormat:@"Window: \"%@\"", winTitle]];
  }
  if (focusedIdx >= 0 && static_cast<NSUInteger>(focusedIdx) < nodeLines.count) {
    [outputLines addObject:[NSString stringWithFormat:@"Focused: %@", nodeLines[focusedIdx]]];
  }
  [outputLines addObjectsFromArray:nodeLines];
  if (omittedCount > 0) {
    [outputLines addObject:[NSString stringWithFormat:@"truncated: %zu nodes omitted", omittedCount]];
  }

  NSMutableDictionary* resp = [NSMutableDictionary dictionaryWithDictionary:@{
    @"id" : reqId,
    @"ok" : @(true),
    @"generation" : @(gen),
    @"pid" : @(pid),
    @"app" : resolvedApp ?: @"",
    @"truncated" : @(omittedCount > 0),
    @"count" : @(capturedEls.count),
    @"text" : [outputLines componentsJoinedByString:@"\n"],
  }];
  if (resolvedBundleId.length > 0) resp[@"appId"] = resolvedBundleId;
  if (winTitle.length > 0) resp[@"windowTitle"] = winTitle;
  WriteJsonLine(resp);
}

void HandleElementAction(NSDictionary* req, const std::vector<CachedSnapshot>& snapshots) {
  id reqId = req[@"id"] ?: @(0);
  if (!AXIsProcessTrusted()) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"macos_ax_untrusted"});
    return;
  }
  uint64_t gen = [req[@"generation"] respondsToSelector:@selector(unsignedLongLongValue)]
                     ? [req[@"generation"] unsignedLongLongValue]
                     : 0;
  pid_t reqPid = [req[@"pid"] respondsToSelector:@selector(intValue)]
                     ? static_cast<pid_t>([req[@"pid"] intValue])
                     : 0;
  NSInteger index = [req[@"elementIndex"] respondsToSelector:@selector(integerValue)]
                        ? [req[@"elementIndex"] integerValue]
                        : -1;
  NSString* action = [req[@"action"] isKindOfClass:[NSString class]] ? req[@"action"] : @"";
  int64_t timeoutMs = [req[@"timeoutMs"] respondsToSelector:@selector(longLongValue)]
                          ? [req[@"timeoutMs"] longLongValue]
                          : 5000;
  if (timeoutMs <= 0) timeoutMs = 5000;
  auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
  auto remTimeoutSec = [&]() -> float {
    auto remMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                     deadline - std::chrono::steady_clock::now())
                     .count();
    if (remMs <= 0) return 0.01f;
    return std::clamp(static_cast<float>(remMs) / 1000.0f, 0.02f, 1.5f);
  };

  const CachedSnapshot* snap = nullptr;
  for (auto it = snapshots.rbegin(); it != snapshots.rend(); ++it) {
    if (it->generation == gen) {
      snap = &(*it);
      break;
    }
  }
  if (!snap) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"element_index_stale:missing_snapshot"});
    return;
  }
  if (reqPid > 0 && snap->pid != reqPid) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"element_index_stale:process_changed"});
    return;
  }
  uint64_t curSec = 0;
  int64_t curUsec = 0;
  if (!ProcessStartTime(snap->pid, &curSec, &curUsec) ||
      (snap->start_sec != 0 && (curSec != snap->start_sec || curUsec != snap->start_usec))) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"element_index_stale:process_changed"});
    return;
  }
  if (index < 0 || static_cast<NSUInteger>(index) >= snap->elements.count) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"element_index_out_of_range"});
    return;
  }

  AXUIElementRef el = (__bridge AXUIElementRef)snap->elements[static_cast<NSUInteger>(index)];
  AXUIElementSetMessagingTimeout(el, remTimeoutSec());

  AXError liveRoleErr = kAXErrorSuccess;
  id liveRole = CopyAxAttrWithError(el, kAXRoleAttribute, &liveRoleErr);
  if (std::chrono::steady_clock::now() >= deadline) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"deadline_exceeded", @"timedOut" : @(true)});
    return;
  }
  if (liveRoleErr == kAXErrorAPIDisabled) {
    NSString* bundleId = BundleIdForPid(snap->pid);
    NSString* appName = snap->app_key.empty() ? nil : [NSString stringWithUTF8String:snap->app_key.c_str()];
    uint32_t winId = FindLargestVisibleWindowIdForPid(snap->pid);
    WriteJsonLine(BuildAxDisabledResponseForTarget(reqId, appName, bundleId, snap->pid, winId));
    return;
  }
  if (!liveRole) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"element_index_stale:element_invalid"});
    return;
  }

  if ([action isEqualToString:@"click"] || [action isEqualToString:@"perform_secondary_action"]) {
    CFStringRef axAct = [action isEqualToString:@"perform_secondary_action"]
                            ? kAXShowMenuAction
                            : kAXPressAction;
    if (std::chrono::steady_clock::now() >= deadline) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"deadline_exceeded", @"timedOut" : @(true)});
      return;
    }
    AXUIElementSetMessagingTimeout(el, remTimeoutSec());
    AXError perfErr = AXUIElementPerformAction(el, axAct);
    if (perfErr == kAXErrorSuccess) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(true)});
      return;
    }
    if (perfErr == kAXErrorAPIDisabled) {
      NSString* bundleId = BundleIdForPid(snap->pid);
      NSString* appName = snap->app_key.empty() ? nil : [NSString stringWithUTF8String:snap->app_key.c_str()];
      uint32_t winId = FindLargestVisibleWindowIdForPid(snap->pid);
      WriteJsonLine(BuildAxDisabledResponseForTarget(reqId, appName, bundleId, snap->pid, winId));
      return;
    }
    if (perfErr != kAXErrorActionUnsupported && perfErr != kAXErrorAttributeUnsupported) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"ax_action_failed"});
      return;
    }
    if (std::chrono::steady_clock::now() >= deadline) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"deadline_exceeded", @"timedOut" : @(true)});
      return;
    }
    AXUIElementSetMessagingTimeout(el, remTimeoutSec());
    CGRect frame = CGRectZero;
    id pos = CopyAxAttr(el, kAXPositionAttribute);
    id sz = CopyAxAttr(el, kAXSizeAttribute);
    if (std::chrono::steady_clock::now() >= deadline) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"deadline_exceeded", @"timedOut" : @(true)});
      return;
    }
    if (!ExtractAxFrame(pos, sz, &frame) || frame.size.width <= 0 || frame.size.height <= 0) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"ax_action_failed"});
      return;
    }
    CGPoint pt = CGPointMake(CGRectGetMidX(frame), CGRectGetMidY(frame));
    if (!PointHitsExpectedPidWindow(pt, snap->pid)) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"element_occluded"});
      return;
    }
    AXUIElementRef rawSysAx = AXUIElementCreateSystemWide();
    if (!rawSysAx) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"ax_action_target_unverified"});
      return;
    }
    id sysAxObj = CFBridgingRelease(rawSysAx);
    AXUIElementRef sysAx = (__bridge AXUIElementRef)sysAxObj;
    AXUIElementSetMessagingTimeout(sysAx, remTimeoutSec());
    AXUIElementRef rawHit = nullptr;
    AXError hitErr = AXUIElementCopyElementAtPosition(
        sysAx, static_cast<float>(pt.x), static_cast<float>(pt.y), &rawHit);
    id hitObj = rawHit ? CFBridgingRelease(rawHit) : nil;
    if (std::chrono::steady_clock::now() >= deadline) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"deadline_exceeded", @"timedOut" : @(true)});
      return;
    }
    pid_t hitPid = 0;
    BOOL samePid = hitObj &&
                   AXUIElementGetPid((__bridge AXUIElementRef)hitObj, &hitPid) == kAXErrorSuccess &&
                   hitPid == snap->pid;
    if (hitErr != kAXErrorSuccess || !hitObj || !samePid || !CFEqual((__bridge CFTypeRef)hitObj, el)) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"element_occluded"});
      return;
    }
    CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStatePrivate);
    BOOL secondary = [action isEqualToString:@"perform_secondary_action"];
    CGEventRef down = CGEventCreateMouseEvent(
        src, secondary ? kCGEventRightMouseDown : kCGEventLeftMouseDown, pt,
        secondary ? kCGMouseButtonRight : kCGMouseButtonLeft);
    CGEventRef up = CGEventCreateMouseEvent(
        src, secondary ? kCGEventRightMouseUp : kCGEventLeftMouseUp, pt,
        secondary ? kCGMouseButtonRight : kCGMouseButtonLeft);
    if (src) CFRelease(src);
    if (!down || !up) {
      if (down) CFRelease(down);
      if (up) CFRelease(up);
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"cgevent_mouse_create_failed"});
      return;
    }
    CGEventPost(kCGHIDEventTap, down);
    CGEventPost(kCGHIDEventTap, up);
    CFRelease(down);
    CFRelease(up);
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(true)});
    return;
  }

  if ([action isEqualToString:@"set_value"]) {
    NSString* value = [req[@"value"] isKindOfClass:[NSString class]] ? req[@"value"] : nil;
    if (!value) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"invalid_set_value_args"});
      return;
    }
    Boolean settable = false;
    if (AXUIElementIsAttributeSettable(el, kAXValueAttribute, &settable) != kAXErrorSuccess ||
        !settable) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"ax_value_not_settable"});
      return;
    }
    if (std::chrono::steady_clock::now() >= deadline) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"deadline_exceeded", @"timedOut" : @(true)});
      return;
    }
    AXUIElementSetMessagingTimeout(el, remTimeoutSec());
    AXError setErr = AXUIElementSetAttributeValue(el, kAXValueAttribute, (__bridge CFTypeRef)value);
    if (setErr == kAXErrorSuccess) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(true)});
    } else if (setErr == kAXErrorAPIDisabled) {
      NSString* bundleId = BundleIdForPid(snap->pid);
      NSString* appName = snap->app_key.empty() ? nil : [NSString stringWithUTF8String:snap->app_key.c_str()];
      uint32_t winId = FindLargestVisibleWindowIdForPid(snap->pid);
      WriteJsonLine(BuildAxDisabledResponseForTarget(reqId, appName, bundleId, snap->pid, winId));
    } else {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"ax_set_value_failed"});
    }
    return;
  }

  if ([action isEqualToString:@"element_frame"]) {
    CGRect frame = CGRectZero;
    id pos = CopyAxAttr(el, kAXPositionAttribute);
    id sz = CopyAxAttr(el, kAXSizeAttribute);
    if (std::chrono::steady_clock::now() >= deadline) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"deadline_exceeded", @"timedOut" : @(true)});
      return;
    }
    if (!ExtractAxFrame(pos, sz, &frame) || frame.size.width <= 0 || frame.size.height <= 0) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"ax_frame_unavailable"});
      return;
    }
    WriteJsonLine(@{
      @"id" : reqId,
      @"ok" : @(true),
      @"x" : @(CGRectGetMidX(frame)),
      @"y" : @(CGRectGetMidY(frame)),
    });
    return;
  }

  WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"unsupported_element_action"});
}

// ---------- Fast Native CGEvent Input Handlers ----------

constexpr size_t kMaxUtf16ChunkUnits = 20;
constexpr int64_t kDefaultInputTimeoutMs = 5000;
constexpr int64_t kMaxHoldKeyDurationMs = 10000;

bool IsRealNumber(id val);

bool MonotonicNowMs(int64_t* outMs) {
  struct timespec ts {};
  if (::clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return false;
  *outMs = static_cast<int64_t>(ts.tv_sec) * 1000LL +
           static_cast<int64_t>(ts.tv_nsec) / 1000000LL;
  return true;
}

std::chrono::steady_clock::time_point ComputeRequestDeadline(
    NSDictionary* req,
    int64_t defaultTimeoutMs) {
  auto nowSteady = std::chrono::steady_clock::now();
  id rawAbs = req[@"deadlineMonotonicMs"];
  int64_t nowMs = 0;
  if (IsRealNumber(rawAbs) && MonotonicNowMs(&nowMs)) {
    int64_t remMs = [(NSNumber*)rawAbs longLongValue] - nowMs;
    if (remMs <= 0) return nowSteady;
    return nowSteady + std::chrono::milliseconds(remMs);
  }
  int64_t timeoutMs = IsRealNumber(req[@"timeoutMs"])
                          ? [req[@"timeoutMs"] longLongValue]
                          : defaultTimeoutMs;
  if (timeoutMs <= 0) timeoutMs = defaultTimeoutMs;
  return nowSteady + std::chrono::milliseconds(timeoutMs);
}

std::chrono::steady_clock::time_point ComputeInputDeadline(NSDictionary* req) {
  return ComputeRequestDeadline(req, kDefaultInputTimeoutMs);
}

bool IsRealNumber(id val) {
  if (![val isKindOfClass:[NSNumber class]]) return false;
  return CFGetTypeID((__bridge CFTypeRef)val) != CFBooleanGetTypeID();
}

bool ExtractFiniteDouble(id val, double* out) {
  if (!IsRealNumber(val)) return false;
  double d = [(NSNumber*)val doubleValue];
  if (!std::isfinite(d)) return false;
  *out = d;
  return true;
}

bool ParseMouseButtonSpec(
    id btnObj,
    CGMouseButton* outBtn,
    CGEventType* outDown,
    CGEventType* outUp,
    CGEventType* outDrag) {
  NSString* s = @"left";
  if (btnObj && btnObj != (id)kCFNull) {
    if (![btnObj isKindOfClass:[NSString class]]) return false;
    s = [(NSString*)btnObj lowercaseString];
  }
  if ([s isEqualToString:@"left"]) {
    *outBtn = kCGMouseButtonLeft;
    *outDown = kCGEventLeftMouseDown;
    *outUp = kCGEventLeftMouseUp;
    *outDrag = kCGEventLeftMouseDragged;
    return true;
  }
  if ([s isEqualToString:@"right"]) {
    *outBtn = kCGMouseButtonRight;
    *outDown = kCGEventRightMouseDown;
    *outUp = kCGEventRightMouseUp;
    *outDrag = kCGEventRightMouseDragged;
    return true;
  }
  if ([s isEqualToString:@"middle"]) {
    *outBtn = kCGMouseButtonCenter;
    *outDown = kCGEventOtherMouseDown;
    *outUp = kCGEventOtherMouseUp;
    *outDrag = kCGEventOtherMouseDragged;
    return true;
  }
  return false;
}

bool IsStdinReadableOrClosed();

NSString* CheckInputCommitGate(
    std::chrono::steady_clock::time_point deadline,
    bool dispatchedAny,
    bool* outCancelled,
    bool* outTimedOut) {
  if (IsStdinReadableOrClosed()) {
    if (outCancelled) *outCancelled = true;
    return dispatchedAny ? @"direct_input_partial_delivery" : @"authority_revoked";
  }
  if (std::chrono::steady_clock::now() >= deadline) {
    if (outTimedOut) *outTimedOut = true;
    return dispatchedAny ? @"direct_input_partial_delivery" : @"deadline_exceeded";
  }
  return nil;
}

bool CheckAndWriteCommitGateFailure(
    id reqId,
    std::chrono::steady_clock::time_point deadline,
    bool dispatchedAny) {
  bool cancelled = false;
  bool timedOut = false;
  NSString* code = CheckInputCommitGate(deadline, dispatchedAny, &cancelled, &timedOut);
  if (!code) return true;
  NSMutableDictionary* resp = [NSMutableDictionary dictionaryWithDictionary:@{
    @"id" : reqId,
    @"ok" : @(false),
    @"code" : code,
  }];
  if (cancelled) resp[@"cancelled"] = @(true);
  if (timedOut) resp[@"timedOut"] = @(true);
  WriteJsonLine(resp);
  return false;
}

bool CheckInputPreflightAndDeadline(
    id reqId,
    std::chrono::steady_clock::time_point deadline) {
  if (!CGPreflightPostEventAccess()) {
    WriteJsonLine(@{
      @"id" : reqId,
      @"ok" : @(false),
      @"code" : @"macos_post_event_access_denied",
    });
    return false;
  }
  return CheckAndWriteCommitGateFailure(reqId, deadline, false);
}

bool CurrentCursorLocation(CGPoint* outPt) {
  CGEventRef ev = CGEventCreate(nullptr);
  if (!ev) return false;
  *outPt = CGEventGetLocation(ev);
  CFRelease(ev);
  return std::isfinite(outPt->x) && std::isfinite(outPt->y);
}

struct WindowCandidateRect {
  CGRect bounds = CGRectZero;
  NSString* title = nil;
  NSUInteger index = 0;
  pid_t pid = 0;
  uint32_t window_id = 0;
};

enum class FocusedMatchTier {
  kNone = 0,
  kBoundsOnly = 1,
  kExactTitle = 2,
};

FocusedMatchTier ClassifyFocusedWindowCandidate(
    const WindowCandidateRect& c,
    pid_t targetPid,
    CGRect focusedFrame,
    NSString* focusedTitle,
    uint32_t expectedWindowId) {
  if (targetPid > 0 && c.pid != targetPid) return FocusedMatchTier::kNone;
  if (expectedWindowId > 0 && c.window_id != expectedWindowId) return FocusedMatchTier::kNone;
  if (!BoundsMatchFocusedWindow(c.bounds, focusedFrame)) return FocusedMatchTier::kNone;
  if (focusedTitle.length > 0 && c.title.length > 0) {
    // Both titles are known: exact match takes priority; conflicting titles are rejected.
    return [c.title isEqualToString:focusedTitle]
               ? FocusedMatchTier::kExactTitle
               : FocusedMatchTier::kNone;
  }
  return FocusedMatchTier::kBoundsOnly;
}

NSUInteger SelectTargetWindowCandidateIndex(
    const std::vector<WindowCandidateRect>& candidates,
    pid_t targetPid,
    bool hasFocusedHint,
    CGRect focusedFrame,
    NSString* focusedTitle,
    uint32_t expectedWindowId = 0) {
  if (candidates.empty()) return NSNotFound;
  if (!hasFocusedHint) {
    return 0;
  }
  NSUInteger firstBoundsIdx = NSNotFound;
  for (NSUInteger i = 0; i < candidates.size(); ++i) {
    FocusedMatchTier tier = ClassifyFocusedWindowCandidate(
        candidates[i], targetPid, focusedFrame, focusedTitle, expectedWindowId);
    if (tier == FocusedMatchTier::kExactTitle) return i;
    if (tier == FocusedMatchTier::kBoundsOnly && firstBoundsIdx == NSNotFound) {
      firstBoundsIdx = i;
    }
  }
  // When AX confirmed a focused window, fail closed (NSNotFound) if that identity/geometry is gone.
  return firstBoundsIdx;
}

uint32_t FindUniqueFocusedWindowId(
    const std::vector<WindowCandidateRect>& candidates,
    pid_t targetPid,
    CGRect focusedFrame,
    NSString* focusedTitle) {
  uint32_t exactWid = 0;
  int exactCount = 0;
  uint32_t boundsWid = 0;
  int boundsCount = 0;
  for (const auto& c : candidates) {
    FocusedMatchTier tier =
        ClassifyFocusedWindowCandidate(c, targetPid, focusedFrame, focusedTitle, 0);
    if (tier == FocusedMatchTier::kExactTitle) {
      if (c.window_id > 0) exactWid = c.window_id;
      exactCount++;
    } else if (tier == FocusedMatchTier::kBoundsOnly) {
      if (c.window_id > 0) boundsWid = c.window_id;
      boundsCount++;
    }
  }
  // Exact title matches strictly outrank untitled/bounds-only candidates (matches selection order).
  if (exactCount > 0) {
    return exactCount == 1 ? exactWid : 0;
  }
  return boundsCount == 1 ? boundsWid : 0;
}

bool CollectTargetWindowCandidates(
    NSArray* arr,
    NSString* app,
    pid_t bundlePid,
    std::vector<WindowCandidateRect>* outCandidates) {
  outCandidates->clear();
  auto pushEntry = [&](NSDictionary* entry, NSUInteger idx, pid_t pid) {
    NSDictionary* boundsDict = entry[(id)kCGWindowBounds];
    CGRect bounds = CGRectZero;
    if (!boundsDict ||
        !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &bounds)) {
      return;
    }
    if (bounds.size.width <= 0 || bounds.size.height <= 0) return;
    NSNumber* widNum = entry[(id)kCGWindowNumber];
    uint32_t wid = (widNum && widNum.longLongValue > 0)
                       ? static_cast<uint32_t>(widNum.unsignedIntValue)
                       : 0;
    outCandidates->push_back(WindowCandidateRect{
        bounds,
        SanitizeInlineText(entry[(id)kCGWindowName], 160),
        idx,
        pid,
        wid,
    });
  };
  for (NSUInteger i = 0; i < arr.count; ++i) {
    NSDictionary* entry = arr[i];
    NSNumber* layer = entry[(id)kCGWindowLayer];
    if (!layer || layer.intValue != 0) continue;
    NSString* owner = entry[(id)kCGWindowOwnerName];
    if ([owner isKindOfClass:[NSString class]] && AppMatchesTarget(owner, app)) {
      NSNumber* pidNum = entry[(id)kCGWindowOwnerPID];
      pushEntry(entry, i, pidNum ? static_cast<pid_t>(pidNum.intValue) : 0);
    }
  }
  if (outCandidates->empty() && bundlePid > 0) {
    for (NSUInteger i = 0; i < arr.count; ++i) {
      NSDictionary* entry = arr[i];
      NSNumber* layer = entry[(id)kCGWindowLayer];
      if (!layer || layer.intValue != 0) continue;
      NSNumber* pidNum = entry[(id)kCGWindowOwnerPID];
      if (!pidNum || pidNum.intValue != bundlePid) continue;
      pushEntry(entry, i, bundlePid);
    }
  }
  return !outCandidates->empty();
}

template <typename CopyListFn, typename QueryAxFn, typename HitTestFn>
bool ResolveWindowPointWithProviders(
    NSDictionary* req,
    NSString* xKey,
    NSString* yKey,
    bool checkOcclusion,
    std::chrono::steady_clock::time_point deadline,
    pid_t bundlePid,
    CopyListFn&& copyWindowList,
    QueryAxFn&& queryAxHint,
    HitTestFn&& queryHitTest,
    CGPoint* outPt,
    NSString** outErrCode) {
  double x = 0.0;
  double y = 0.0;
  if (!ExtractFiniteDouble(req[xKey], &x) || !ExtractFiniteDouble(req[yKey], &y)) {
    if (outErrCode) *outErrCode = @"invalid_coordinates";
    return false;
  }
  BOOL screenCoords = [req[@"screenCoords"] isKindOfClass:[NSNumber class]] &&
                      [(NSNumber*)req[@"screenCoords"] boolValue];
  NSString* app = [req[@"app"] isKindOfClass:[NSString class]]
                      ? [(NSString*)req[@"app"] stringByTrimmingCharactersInSet:
                                                     [NSCharacterSet whitespaceAndNewlineCharacterSet]]
                      : @"";
  if (app.length == 0) {
    if (!screenCoords && (x < 0.0 || y < 0.0)) {
      if (outErrCode) *outErrCode = @"invalid_coordinates";
      return false;
    }
    *outPt = CGPointMake(x, y);
    return true;
  }
  if (!screenCoords && (x < 0.0 || y < 0.0)) {
    if (outErrCode) *outErrCode = @"coords_out_of_window";
    return false;
  }
  NSArray* arr = copyWindowList();
  if (!arr) {
    if (outErrCode) *outErrCode = @"macos_window_list_unavailable";
    return false;
  }
  std::vector<WindowCandidateRect> candidates;
  if (!CollectTargetWindowCandidates(arr, app, bundlePid, &candidates)) {
    if (outErrCode) *outErrCode = @"window_not_found";
    return false;
  }
  NSUInteger selectedIdx = 0;
  if (candidates.size() > 1) {
    pid_t targetPid = candidates[0].pid;
    if (bundlePid > 0) {
      for (const auto& c : candidates) {
        if (c.pid == bundlePid) {
          targetPid = bundlePid;
          break;
        }
      }
    }
    if (std::chrono::steady_clock::now() >= deadline) {
      if (outErrCode) *outErrCode = @"deadline_exceeded";
      return false;
    }
    CGRect focusedFrame = CGRectZero;
    NSString* focusedTitle = nil;
    bool axTimedOut = false;
    bool hasFocusedHint =
        queryAxHint(targetPid, deadline, &focusedFrame, &focusedTitle, &axTimedOut);
    if (axTimedOut) {
      if (outErrCode) *outErrCode = @"deadline_exceeded";
      return false;
    }
    if (std::chrono::steady_clock::now() >= deadline) {
      if (outErrCode) *outErrCode = @"deadline_exceeded";
      return false;
    }
    uint32_t expectedWindowId =
        hasFocusedHint
            ? FindUniqueFocusedWindowId(candidates, targetPid, focusedFrame, focusedTitle)
            : 0;
    // Refresh CGWindowList AFTER the synchronous AX query so bounds and occlusion
    // checks reflect the current stacking order rather than a stale pre-AX snapshot.
    arr = copyWindowList();
    if (!arr) {
      if (outErrCode) *outErrCode = @"macos_window_list_unavailable";
      return false;
    }
    if (!CollectTargetWindowCandidates(arr, app, bundlePid, &candidates)) {
      if (outErrCode) *outErrCode = @"window_not_found";
      return false;
    }
    selectedIdx = SelectTargetWindowCandidateIndex(
        candidates, targetPid, hasFocusedHint, focusedFrame, focusedTitle, expectedWindowId);
    if (selectedIdx == NSNotFound) {
      if (outErrCode) *outErrCode = @"window_not_found";
      return false;
    }
  }
  NSUInteger matchedIdx = candidates[selectedIdx].index;
  CGRect bounds = candidates[selectedIdx].bounds;
  double sx = 0.0;
  double sy = 0.0;
  if (screenCoords) {
    if (bounds.size.width <= 0 || bounds.size.height <= 0 ||
        x < bounds.origin.x || y < bounds.origin.y ||
        x > bounds.origin.x + bounds.size.width ||
        y > bounds.origin.y + bounds.size.height) {
      if (outErrCode) *outErrCode = @"coords_out_of_window";
      return false;
    }
    sx = x;
    sy = y;
  } else {
    if (bounds.size.width <= 0 || bounds.size.height <= 0 ||
        x > bounds.size.width || y > bounds.size.height) {
      if (outErrCode) *outErrCode = @"coords_out_of_window";
      return false;
    }
    sx = bounds.origin.x + x;
    sy = bounds.origin.y + y;
  }
  if (checkOcclusion) {
    uint32_t matchedWindowId = candidates[selectedIdx].window_id;
    if (IsTargetWindowPointOccluded(
            arr, matchedIdx, matchedWindowId, CGPointMake(sx, sy), queryHitTest)) {
      if (outErrCode) *outErrCode = @"window_occluded";
      return false;
    }
  }
  *outPt = CGPointMake(sx, sy);
  return true;
}

bool ResolveScreenPointForRequest(
    NSDictionary* req,
    NSString* xKey,
    NSString* yKey,
    bool checkOcclusion,
    std::chrono::steady_clock::time_point deadline,
    CGPoint* outPt,
    NSString** outErrCode) {
  NSString* app = [req[@"app"] isKindOfClass:[NSString class]]
                      ? [(NSString*)req[@"app"] stringByTrimmingCharactersInSet:
                                                     [NSCharacterSet whitespaceAndNewlineCharacterSet]]
                      : @"";
  pid_t bundlePid = 0;
  if ([app containsString:@"."]) {
    NSArray<NSRunningApplication*>* apps =
        [NSRunningApplication runningApplicationsWithBundleIdentifier:app];
    if (apps.count > 0 && apps.firstObject.processIdentifier > 0) {
      bundlePid = apps.firstObject.processIdentifier;
    }
  }
  return ResolveWindowPointWithProviders(
      req,
      xKey,
      yKey,
      checkOcclusion,
      deadline,
      bundlePid,
      []() -> NSArray* {
        CFArrayRef list = CGWindowListCopyWindowInfo(
            kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
            kCGNullWindowID);
        if (!list) return nil;
        return CFBridgingRelease(list);
      },
      [](pid_t pid,
         std::chrono::steady_clock::time_point dl,
         CGRect* outFrame,
         NSString** outTitle,
         bool* outTimedOut) -> bool {
        return QueryAxFocusedWindowHint(pid, dl, outFrame, outTitle, outTimedOut);
      },
      QueryMacosHitTestWindow,
      outPt,
      outErrCode);
}

class CuStdinReader {
 public:
  explicit CuStdinReader(int fd) : fd_(fd) {}

  bool ReadLine(std::string* out) {
    out->clear();
    while (true) {
      size_t nl = buf_.find('\n');
      if (nl != std::string::npos) {
        *out = buf_.substr(0, nl);
        if (!out->empty() && out->back() == '\r') out->pop_back();
        buf_.erase(0, nl + 1);
        return true;
      }
      char tmp[4096];
      ssize_t n = ::read(fd_, tmp, sizeof(tmp));
      if (n > 0) {
        buf_.append(tmp, static_cast<size_t>(n));
        continue;
      }
      if (n == 0) {
        if (!buf_.empty()) {
          *out = std::move(buf_);
          buf_.clear();
          if (!out->empty() && out->back() == '\r') out->pop_back();
          return true;
        }
        eof_ = true;
        return false;
      }
      if (errno == EINTR) continue;
      if (errno == EAGAIN || errno == EWOULDBLOCK) {
        struct pollfd pfd{fd_, POLLIN | POLLHUP | POLLERR, 0};
        if (::poll(&pfd, 1, -1) <= 0) {
          eof_ = true;
          return false;
        }
        continue;
      }
      eof_ = true;
      return false;
    }
  }

  // Checks BOTH already-buffered bytes (so a pipelined cancel read into buf_
  // alongside the request line is never hidden) AND non-blocking fd poll.
  bool HasPendingCancelOrEof() const {
    if (eof_ || !buf_.empty()) return true;
    struct pollfd pfd{fd_, POLLIN | POLLHUP | POLLERR, 0};
    int rc = ::poll(&pfd, 1, 0);
    return rc > 0 && (pfd.revents & (POLLIN | POLLHUP | POLLERR)) != 0;
  }

 private:
  int fd_;
  std::string buf_;
  bool eof_ = false;
};

CuStdinReader* gActiveStdinReader = nullptr;

bool IsStdinReadableOrClosed() {
  if (gActiveStdinReader != nullptr) {
    return gActiveStdinReader->HasPendingCancelOrEof();
  }
  struct pollfd pfd;
  pfd.fd = STDIN_FILENO;
  pfd.events = POLLIN | POLLHUP | POLLERR;
  pfd.revents = 0;
  int rc = poll(&pfd, 1, 0);
  return rc > 0 && (pfd.revents & (POLLIN | POLLHUP | POLLERR)) != 0;
}

bool PostKeyCodeWithFlags(CGEventSourceRef src, CGKeyCode keyCode, bool down, CGEventFlags flags) {
  CGEventRef ev = CGEventCreateKeyboardEvent(src, keyCode, down);
  if (!ev) return false;
  CGEventSetFlags(ev, flags);
  CGEventPost(kCGHIDEventTap, ev);
  CFRelease(ev);
  return true;
}

bool PostUnicodeChunk(CGEventSourceRef src, const UniChar* units, UniCharCount count) {
  if (count == 0) return true;
  CGEventRef down = CGEventCreateKeyboardEvent(src, 0, true);
  CGEventRef up = CGEventCreateKeyboardEvent(src, 0, false);
  if (!down || !up) {
    if (down) CFRelease(down);
    if (up) CFRelease(up);
    return false;
  }
  CGEventSetFlags(down, 0);
  CGEventSetFlags(up, 0);
  CGEventKeyboardSetUnicodeString(down, count, units);
  CGEventKeyboardSetUnicodeString(up, count, units);
  CGEventPost(kCGHIDEventTap, down);
  CGEventPost(kCGHIDEventTap, up);
  CFRelease(down);
  CFRelease(up);
  return true;
}

bool MapKeyNameToMacKeyCode(NSString* rawName, CGKeyCode* outCode, bool* outNeedsShift) {
  if (!rawName.length) return false;
  *outNeedsShift = false;
  if ([rawName isEqualToString:@"\n"] || [rawName isEqualToString:@"\r"]) {
    *outCode = 36;
    return true;
  }
  if ([rawName isEqualToString:@"\t"]) {
    *outCode = 48;
    return true;
  }
  if ([rawName isEqualToString:@" "]) {
    *outCode = 49;
    return true;
  }
  NSString* lower = [rawName lowercaseString];
  if ([lower isEqualToString:@"return"] || [lower isEqualToString:@"enter"] ||
      [lower isEqualToString:@"kp_enter"]) {
    *outCode = 36;
    return true;
  }
  if ([lower isEqualToString:@"tab"]) { *outCode = 48; return true; }
  if ([lower isEqualToString:@"escape"] || [lower isEqualToString:@"esc"]) { *outCode = 53; return true; }
  if ([lower isEqualToString:@"space"] || [lower isEqualToString:@"spacebar"]) { *outCode = 49; return true; }
  if ([lower isEqualToString:@"backspace"] || [lower isEqualToString:@"delete"] ||
      [lower isEqualToString:@"del"] || [lower isEqualToString:@"bs"]) {
    *outCode = 51;
    return true;
  }
  if ([lower isEqualToString:@"forwarddelete"] || [lower isEqualToString:@"forward_delete"] ||
      [lower isEqualToString:@"fwd_delete"]) {
    *outCode = 117;
    return true;
  }
  if ([lower isEqualToString:@"left"] || [lower isEqualToString:@"arrowleft"] ||
      [lower isEqualToString:@"arrow_left"]) { *outCode = 123; return true; }
  if ([lower isEqualToString:@"right"] || [lower isEqualToString:@"arrowright"] ||
      [lower isEqualToString:@"arrow_right"]) { *outCode = 124; return true; }
  if ([lower isEqualToString:@"down"] || [lower isEqualToString:@"arrowdown"] ||
      [lower isEqualToString:@"arrow_down"]) { *outCode = 125; return true; }
  if ([lower isEqualToString:@"up"] || [lower isEqualToString:@"arrowup"] ||
      [lower isEqualToString:@"arrow_up"]) { *outCode = 126; return true; }
  if ([lower isEqualToString:@"home"]) { *outCode = 115; return true; }
  if ([lower isEqualToString:@"end"]) { *outCode = 119; return true; }
  if ([lower isEqualToString:@"pageup"] || [lower isEqualToString:@"page_up"] ||
      [lower isEqualToString:@"pgup"]) { *outCode = 116; return true; }
  if ([lower isEqualToString:@"pagedown"] || [lower isEqualToString:@"page_down"] ||
      [lower isEqualToString:@"pgdn"]) { *outCode = 121; return true; }
  if ([lower isEqualToString:@"capslock"] || [lower isEqualToString:@"caps_lock"]) {
    *outCode = 57;
    return true;
  }
  static const CGKeyCode kFuncCodes[20] = {
      122, 120, 99, 118, 96, 97, 98, 100, 101, 109,
      103, 111, 105, 107, 113, 106, 64, 79, 80, 90,
  };
  if (lower.length >= 2 && lower.length <= 3 && [lower characterAtIndex:0] == 'f') {
    int fnum = [[lower substringFromIndex:1] intValue];
    NSString* formatted = [NSString stringWithFormat:@"f%d", fnum];
    if (fnum >= 1 && fnum <= 20 && [formatted isEqualToString:lower]) {
      *outCode = kFuncCodes[fnum - 1];
      return true;
    }
  }
  if (rawName.length == 1) {
    unichar ch = [rawName characterAtIndex:0];
    if (ch >= 'A' && ch <= 'Z') {
      ch = static_cast<unichar>(ch + ('a' - 'A'));
    }
    switch (ch) {
      case 'a': *outCode = 0; return true;
      case 's': *outCode = 1; return true;
      case 'd': *outCode = 2; return true;
      case 'f': *outCode = 3; return true;
      case 'h': *outCode = 4; return true;
      case 'g': *outCode = 5; return true;
      case 'z': *outCode = 6; return true;
      case 'x': *outCode = 7; return true;
      case 'c': *outCode = 8; return true;
      case 'v': *outCode = 9; return true;
      case 'b': *outCode = 11; return true;
      case 'q': *outCode = 12; return true;
      case 'w': *outCode = 13; return true;
      case 'e': *outCode = 14; return true;
      case 'r': *outCode = 15; return true;
      case 'y': *outCode = 16; return true;
      case 't': *outCode = 17; return true;
      case '1': *outCode = 18; return true;
      case '2': *outCode = 19; return true;
      case '3': *outCode = 20; return true;
      case '4': *outCode = 21; return true;
      case '6': *outCode = 22; return true;
      case '5': *outCode = 23; return true;
      case '=': *outCode = 24; return true;
      case '9': *outCode = 25; return true;
      case '7': *outCode = 26; return true;
      case '-': *outCode = 27; return true;
      case '8': *outCode = 28; return true;
      case '0': *outCode = 29; return true;
      case ']': *outCode = 30; return true;
      case 'o': *outCode = 31; return true;
      case 'u': *outCode = 32; return true;
      case '[': *outCode = 33; return true;
      case 'i': *outCode = 34; return true;
      case 'p': *outCode = 35; return true;
      case 'l': *outCode = 37; return true;
      case 'j': *outCode = 38; return true;
      case '\'': *outCode = 39; return true;
      case 'k': *outCode = 40; return true;
      case ';': *outCode = 41; return true;
      case '\\': *outCode = 42; return true;
      case ',': *outCode = 43; return true;
      case '/': *outCode = 44; return true;
      case 'n': *outCode = 45; return true;
      case 'm': *outCode = 46; return true;
      case '.': *outCode = 47; return true;
      case '`': *outCode = 50; return true;
      case '!': *outCode = 18; *outNeedsShift = true; return true;
      case '@': *outCode = 19; *outNeedsShift = true; return true;
      case '#': *outCode = 20; *outNeedsShift = true; return true;
      case '$': *outCode = 21; *outNeedsShift = true; return true;
      case '%': *outCode = 23; *outNeedsShift = true; return true;
      case '^': *outCode = 22; *outNeedsShift = true; return true;
      case '&': *outCode = 26; *outNeedsShift = true; return true;
      case '*': *outCode = 28; *outNeedsShift = true; return true;
      case '(': *outCode = 25; *outNeedsShift = true; return true;
      case ')': *outCode = 29; *outNeedsShift = true; return true;
      case '_': *outCode = 27; *outNeedsShift = true; return true;
      case '+': *outCode = 24; *outNeedsShift = true; return true;
      case '{': *outCode = 33; *outNeedsShift = true; return true;
      case '}': *outCode = 30; *outNeedsShift = true; return true;
      case '|': *outCode = 42; *outNeedsShift = true; return true;
      case ':': *outCode = 41; *outNeedsShift = true; return true;
      case '"': *outCode = 39; *outNeedsShift = true; return true;
      case '<': *outCode = 43; *outNeedsShift = true; return true;
      case '>': *outCode = 47; *outNeedsShift = true; return true;
      case '?': *outCode = 44; *outNeedsShift = true; return true;
      case '~': *outCode = 50; *outNeedsShift = true; return true;
      default: break;
    }
  }
  return false;
}

bool MapModifierToken(NSString* raw, CGEventFlags* outFlag, CGKeyCode* outKeyCode) {
  NSString* lower = [[raw stringByTrimmingCharactersInSet:
                              [NSCharacterSet whitespaceAndNewlineCharacterSet]] lowercaseString];
  if ([lower isEqualToString:@"cmd"] || [lower isEqualToString:@"command"] ||
      [lower isEqualToString:@"super"] || [lower isEqualToString:@"meta"] ||
      [lower isEqualToString:@"win"]) {
    *outFlag = kCGEventFlagMaskCommand;
    *outKeyCode = 55;
    return true;
  }
  if ([lower isEqualToString:@"ctrl"] || [lower isEqualToString:@"control"]) {
    *outFlag = kCGEventFlagMaskControl;
    *outKeyCode = 59;
    return true;
  }
  if ([lower isEqualToString:@"alt"] || [lower isEqualToString:@"option"] ||
      [lower isEqualToString:@"opt"]) {
    *outFlag = kCGEventFlagMaskAlternate;
    *outKeyCode = 58;
    return true;
  }
  if ([lower isEqualToString:@"shift"]) {
    *outFlag = kCGEventFlagMaskShift;
    *outKeyCode = 56;
    return true;
  }
  return false;
}

NSString* ClassifyInputFailure(bool dispatchedAny, NSString* preDispatchCode) {
  return dispatchedAny ? @"direct_input_partial_delivery" : preDispatchCode;
}

template <typename AllocPairFn, typename PostMoveFn, typename CommitGateFn, typename PostPairFn, typename ReleasePairFn>
NSString* RunClickDispatchSequence(
    int clicks,
    AllocPairFn&& allocPair,
    PostMoveFn&& postMove,
    CommitGateFn&& commitGate,
    PostPairFn&& postPair,
    ReleasePairFn&& releasePair,
    bool* outCancelled,
    bool* outTimedOut) {
  struct ClickPair {
    void* down;
    void* up;
  };
  std::vector<ClickPair> pairs;
  pairs.reserve(static_cast<size_t>(clicks));
  for (int state = 1; state <= clicks; ++state) {
    void* down = nullptr;
    void* up = nullptr;
    if (!allocPair(state, &down, &up)) {
      for (auto& p : pairs) releasePair(p.down, p.up);
      return @"cgevent_mouse_create_failed";
    }
    pairs.push_back(ClickPair{down, up});
  }
  if (NSString* err = commitGate(false, outCancelled, outTimedOut)) {
    for (auto& p : pairs) releasePair(p.down, p.up);
    return err;
  }
  bool dispatchedAny = postMove();
  for (size_t i = 0; i < pairs.size(); ++i) {
    if (NSString* err = commitGate(dispatchedAny, outCancelled, outTimedOut)) {
      for (size_t j = i; j < pairs.size(); ++j) releasePair(pairs[j].down, pairs[j].up);
      return err;
    }
    postPair(pairs[i].down, pairs[i].up);
    dispatchedAny = true;
    releasePair(pairs[i].down, pairs[i].up);
  }
  return nil;
}

void HandleClick(NSDictionary* req) {
  id reqId = req[@"id"] ?: @(0);
  auto deadline = ComputeInputDeadline(req);
  BOOL isScreenReq = [req[@"screenCoords"] isKindOfClass:[NSNumber class]] &&
                     [(NSNumber*)req[@"screenCoords"] boolValue];
  if (!isScreenReq && [req[@"smooth"] isKindOfClass:[NSNumber class]] &&
      [(NSNumber*)req[@"smooth"] boolValue]) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"macos_smooth_uses_ocu"});
    return;
  }
  if (!CheckInputPreflightAndDeadline(reqId, deadline)) return;

  CGMouseButton btn = kCGMouseButtonLeft;
  CGEventType downType = kCGEventLeftMouseDown;
  CGEventType upType = kCGEventLeftMouseUp;
  CGEventType dragType = kCGEventLeftMouseDragged;
  id rawBtn = req[@"button"] ?: req[@"mouse_button"];
  if (!ParseMouseButtonSpec(rawBtn, &btn, &downType, &upType, &dragType)) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"invalid_mouse_button"});
    return;
  }
  int clicks = 1;
  id rawClicks = req[@"clicks"] ?: req[@"click_count"];
  if (rawClicks && rawClicks != (id)kCFNull) {
    double c = 0.0;
    if (!ExtractFiniteDouble(rawClicks, &c) || c < 1.0 || c > 3.0) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"invalid_click_count"});
      return;
    }
    clicks = static_cast<int>(std::llround(c));
  }
  CGPoint pt = CGPointZero;
  NSString* coordErr = nil;
  if (!ResolveScreenPointForRequest(req, @"x", @"y", true, deadline, &pt, &coordErr)) {
    NSMutableDictionary* resp = [NSMutableDictionary dictionaryWithDictionary:@{
      @"id" : reqId,
      @"ok" : @(false),
      @"code" : coordErr ?: @"invalid_coordinates",
    }];
    if ([coordErr isEqualToString:@"deadline_exceeded"]) resp[@"timedOut"] = @(true);
    WriteJsonLine(resp);
    return;
  }

  CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStatePrivate);
  bool cancelled = false;
  bool timedOut = false;
  NSString* failCode = RunClickDispatchSequence(
      clicks,
      [&](int state, void** outDown, void** outUp) -> bool {
        CGEventRef down = CGEventCreateMouseEvent(src, downType, pt, btn);
        CGEventRef up = CGEventCreateMouseEvent(src, upType, pt, btn);
        if (!down || !up) {
          if (down) CFRelease(down);
          if (up) CFRelease(up);
          return false;
        }
        CGEventSetFlags(down, 0);
        CGEventSetFlags(up, 0);
        CGEventSetIntegerValueField(down, kCGMouseEventClickState, state);
        CGEventSetIntegerValueField(up, kCGMouseEventClickState, state);
        *outDown = down;
        *outUp = up;
        return true;
      },
      [&]() -> bool {
        CGEventRef moveEv = CGEventCreateMouseEvent(src, kCGEventMouseMoved, pt, kCGMouseButtonLeft);
        if (!moveEv) return false;
        CGEventSetFlags(moveEv, 0);
        CGEventPost(kCGHIDEventTap, moveEv);
        CFRelease(moveEv);
        return true;
      },
      [&](bool dispatchedAny, bool* outC, bool* outT) -> NSString* {
        return CheckInputCommitGate(deadline, dispatchedAny, outC, outT);
      },
      [&](void* downPtr, void* upPtr) {
        CGEventPost(kCGHIDEventTap, static_cast<CGEventRef>(downPtr));
        CGEventPost(kCGHIDEventTap, static_cast<CGEventRef>(upPtr));
      },
      [&](void* downPtr, void* upPtr) {
        CFRelease(static_cast<CGEventRef>(downPtr));
        CFRelease(static_cast<CGEventRef>(upPtr));
      },
      &cancelled,
      &timedOut);
  if (src) CFRelease(src);
  if (failCode) {
    NSMutableDictionary* resp = [NSMutableDictionary dictionaryWithDictionary:@{
      @"id" : reqId,
      @"ok" : @(false),
      @"code" : failCode,
    }];
    if (cancelled) resp[@"cancelled"] = @(true);
    if (timedOut) resp[@"timedOut"] = @(true);
    WriteJsonLine(resp);
    return;
  }
  WriteJsonLine(@{@"id" : reqId, @"ok" : @(true)});
}

void HandleTypeText(NSDictionary* req) {
  id reqId = req[@"id"] ?: @(0);
  auto deadline = ComputeInputDeadline(req);
  NSString* text = [req[@"text"] isKindOfClass:[NSString class]] ? req[@"text"] : nil;
  if (!text) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"invalid_type_text_args"});
    return;
  }
  if (text.length == 0) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(true)});
    return;
  }
  if (!CheckInputPreflightAndDeadline(reqId, deadline)) return;

  CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStatePrivate);
  bool dispatchedAny = false;
  std::vector<UniChar> chunk;
  chunk.reserve(kMaxUtf16ChunkUnits);

  bool cancelled = false;
  auto flushChunk = [&]() -> NSString* {
    if (chunk.empty()) return nil;
    if (IsStdinReadableOrClosed()) {
      cancelled = true;
      return dispatchedAny ? @"direct_input_partial_delivery" : @"authority_revoked";
    }
    if (std::chrono::steady_clock::now() >= deadline) {
      return dispatchedAny ? @"direct_input_partial_delivery" : @"deadline_exceeded";
    }
    if (!PostUnicodeChunk(src, chunk.data(), chunk.size())) {
      return dispatchedAny ? @"direct_input_partial_delivery" : @"cgevent_key_create_failed";
    }
    dispatchedAny = true;
    chunk.clear();
    return nil;
  };

  auto emitSpecialKey = [&](CGKeyCode code) -> NSString* {
    if (NSString* err = flushChunk()) return err;
    if (IsStdinReadableOrClosed()) {
      cancelled = true;
      return dispatchedAny ? @"direct_input_partial_delivery" : @"authority_revoked";
    }
    if (std::chrono::steady_clock::now() >= deadline) {
      return dispatchedAny ? @"direct_input_partial_delivery" : @"deadline_exceeded";
    }
    // Pre-allocate both down and up events so a keyDown can never be posted without a guaranteed keyUp.
    CGEventRef down = CGEventCreateKeyboardEvent(src, code, true);
    CGEventRef up = CGEventCreateKeyboardEvent(src, code, false);
    if (!down || !up) {
      if (down) CFRelease(down);
      if (up) CFRelease(up);
      return dispatchedAny ? @"direct_input_partial_delivery" : @"cgevent_key_create_failed";
    }
    CGEventSetFlags(down, 0);
    CGEventSetFlags(up, 0);
    CGEventPost(kCGHIDEventTap, down);
    dispatchedAny = true;
    CGEventPost(kCGHIDEventTap, up);
    CFRelease(down);
    CFRelease(up);
    return nil;
  };

  NSUInteger len = text.length;
  NSUInteger i = 0;
  NSString* failCode = nil;
  while (i < len && !failCode) {
    unichar ch = [text characterAtIndex:i];
    if (ch == '\r') {
      if (i + 1 < len && [text characterAtIndex:i + 1] == '\n') i++;
      failCode = emitSpecialKey(36);
      i++;
      continue;
    }
    if (ch == '\n') {
      failCode = emitSpecialKey(36);
      i++;
      continue;
    }
    if (ch == '\t') {
      failCode = emitSpecialKey(48);
      i++;
      continue;
    }
    // Never split UTF-16 surrogate pairs across chunks.
    if (ch >= 0xD800 && ch <= 0xDBFF && i + 1 < len) {
      unichar lo = [text characterAtIndex:i + 1];
      if (lo >= 0xDC00 && lo <= 0xDFFF) {
        if (chunk.size() + 2 > kMaxUtf16ChunkUnits) {
          failCode = flushChunk();
          if (failCode) break;
        }
        chunk.push_back(ch);
        chunk.push_back(lo);
        i += 2;
        continue;
      }
    }
    if (chunk.size() + 1 > kMaxUtf16ChunkUnits) {
      failCode = flushChunk();
      if (failCode) break;
    }
    chunk.push_back(ch);
    i++;
  }
  if (!failCode) failCode = flushChunk();
  if (src) CFRelease(src);
  if (failCode) {
    NSMutableDictionary* resp = [NSMutableDictionary dictionaryWithDictionary:@{
      @"id" : reqId,
      @"ok" : @(false),
      @"code" : failCode,
    }];
    if (cancelled) resp[@"cancelled"] = @(true);
    if ([failCode isEqualToString:@"deadline_exceeded"] ||
        std::chrono::steady_clock::now() >= deadline) {
      resp[@"timedOut"] = @(true);
    }
    WriteJsonLine(resp);
    return;
  }
  WriteJsonLine(@{@"id" : reqId, @"ok" : @(true)});
}

}  // namespace

struct KeyPressPlan {
  std::vector<std::pair<CGEventFlags, CGKeyCode>> mods;
  CGKeyCode main_code = 0;
  int64_t hold_ms = 0;
};

#ifdef AIDESK_CU_SERVER_UNIT_TEST
// Expose ParsePressOrHoldKeyPlan for headless unit testing.
#endif
namespace {

bool ParsePressOrHoldKeyPlan(
    NSDictionary* req,
    bool isHold,
    std::chrono::steady_clock::time_point deadline,
    KeyPressPlan* outPlan,
    NSString** outErrCode) {
  if (!outPlan) {
    if (outErrCode) *outErrCode = @"unsupported_key";
    return false;
  }
  *outPlan = KeyPressPlan{};
  NSString* keySpec = [req[@"key"] isKindOfClass:[NSString class]] ? req[@"key"] : nil;
  NSMutableArray<NSString*>* rawMods = [NSMutableArray array];
  if ([req[@"modifiers"] isKindOfClass:[NSArray class]]) {
    for (id m in (NSArray*)req[@"modifiers"]) {
      if (![m isKindOfClass:[NSString class]]) {
        if (outErrCode) *outErrCode = @"unsupported_key";
        return false;
      }
      [rawMods addObject:(NSString*)m];
    }
  }
  if (!keySpec && [req[@"keys"] isKindOfClass:[NSArray class]]) {
    NSArray* arr = (NSArray*)req[@"keys"];
    if (arr.count == 0) {
      if (outErrCode) *outErrCode = @"unsupported_key";
      return false;
    }
    for (NSUInteger idx = 0; idx + 1 < arr.count; ++idx) {
      if (![arr[idx] isKindOfClass:[NSString class]]) {
        if (outErrCode) *outErrCode = @"unsupported_key";
        return false;
      }
      [rawMods addObject:(NSString*)arr[idx]];
    }
    id last = arr.lastObject;
    if (![last isKindOfClass:[NSString class]]) {
      if (outErrCode) *outErrCode = @"unsupported_key";
      return false;
    }
    keySpec = (NSString*)last;
  }
  if (!keySpec.length) {
    if (outErrCode) *outErrCode = @"unsupported_key";
    return false;
  }

  // Split combo strings like "cmd+shift+s" (leaving literal "+" untouched).
  NSString* mainKey = keySpec;
  if (keySpec.length > 1 && [keySpec containsString:@"+"]) {
    NSArray<NSString*>* parts = [keySpec componentsSeparatedByString:@"+"];
    if (parts.count >= 2 && parts.lastObject.length > 0) {
      bool allModsValid = true;
      for (NSUInteger idx = 0; idx + 1 < parts.count; ++idx) {
        CGEventFlags tmpFlag = 0;
        CGKeyCode tmpCode = 0;
        if (!MapModifierToken(parts[idx], &tmpFlag, &tmpCode)) {
          allModsValid = false;
          break;
        }
      }
      if (allModsValid) {
        for (NSUInteger idx = 0; idx + 1 < parts.count; ++idx) {
          [rawMods addObject:parts[idx]];
        }
        mainKey = [parts.lastObject stringByTrimmingCharactersInSet:
                                         [NSCharacterSet whitespaceAndNewlineCharacterSet]];
      }
    }
  }

  int64_t holdMs = 0;
  if (isHold) {
    id rawDur = req[@"holdMs"] ?: req[@"duration_ms"] ?: req[@"durationMs"] ?: req[@"ms"];
    if (rawDur && rawDur != (id)kCFNull) {
      double d = 0.0;
      if (!ExtractFiniteDouble(rawDur, &d) || d < 0.0 || d > static_cast<double>(kMaxHoldKeyDurationMs)) {
        if (outErrCode) *outErrCode = @"invalid_hold_duration";
        return false;
      }
      holdMs = static_cast<int64_t>(std::llround(d));
    } else {
      holdMs = 100;
    }
    auto remMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                     deadline - std::chrono::steady_clock::now())
                     .count();
    if (holdMs >= remMs) {
      if (outErrCode) *outErrCode = @"deadline_exceeded";
      return false;
    }
  }

  CGEventFlags combinedFlags = 0;
  for (NSString* m in rawMods) {
    CGEventFlags f = 0;
    CGKeyCode c = 0;
    if (!MapModifierToken(m, &f, &c)) {
      if (outErrCode) *outErrCode = @"unsupported_key";
      return false;
    }
    if ((combinedFlags & f) == 0) {
      combinedFlags |= f;
      outPlan->mods.emplace_back(f, c);
    }
  }

  CGKeyCode mainCode = 0;
  bool needsShift = false;
  if (!MapKeyNameToMacKeyCode(mainKey, &mainCode, &needsShift)) {
    if (outErrCode) *outErrCode = @"unsupported_key";
    return false;
  }
  if (needsShift && (combinedFlags & kCGEventFlagMaskShift) == 0) {
    combinedFlags |= kCGEventFlagMaskShift;
    outPlan->mods.emplace_back(kCGEventFlagMaskShift, 56);
  }
  outPlan->main_code = mainCode;
  outPlan->hold_ms = holdMs;
  return true;
}

#ifdef AIDESK_CU_SERVER_UNIT_TEST
extern "C" int AideskCuTestClickDispatchSequence(
    int clicks,
    int failAllocAtState,
    bool movePosts,
    bool cancelBeforeFirstPair,
    char* outCodeBuf,
    size_t outCodeLen,
    int* outMoved,
    int* outPostedPairs,
    int* outReleasedPairs) {
  @autoreleasepool {
    if (outCodeBuf && outCodeLen > 0) outCodeBuf[0] = '\0';
    int moved = 0;
    int posted = 0;
    int released = 0;
    int alloced = 0;
    bool cancelled = false;
    bool timedOut = false;
    NSString* failCode = RunClickDispatchSequence(
        clicks,
        [&](int state, void** outDown, void** outUp) -> bool {
          if (state == failAllocAtState) return false;
          alloced++;
          *outDown = reinterpret_cast<void*>(static_cast<uintptr_t>(state * 2));
          *outUp = reinterpret_cast<void*>(static_cast<uintptr_t>(state * 2 + 1));
          return true;
        },
        [&]() -> bool {
          if (!movePosts) return false;
          moved = 1;
          return true;
        },
        [&](bool dispatchedAny, bool* outC, bool* outT) -> NSString* {
          if (cancelBeforeFirstPair && dispatchedAny && posted == 0) {
            if (outC) *outC = true;
            return ClassifyInputFailure(dispatchedAny, @"authority_revoked");
          }
          (void)outT;
          return nil;
        },
        [&](void*, void*) { posted++; },
        [&](void*, void*) { released++; },
        &cancelled,
        &timedOut);
    if (outMoved) *outMoved = moved;
    if (outPostedPairs) *outPostedPairs = posted;
    if (outReleasedPairs) *outReleasedPairs = released;
    if (failCode && outCodeBuf && outCodeLen > 0 && failCode.UTF8String) {
      std::strncpy(outCodeBuf, failCode.UTF8String, outCodeLen - 1);
      outCodeBuf[outCodeLen - 1] = '\0';
    }
    return (alloced == released) ? (failCode ? 0 : 1) : -1;
  }
}

extern "C" int AideskCuTestDeadlineAndCommitGate(
    int64_t deadlineOffsetMs,
    bool simulateCancel,
    bool dispatchedAny,
    char* outCodeBuf,
    size_t outCodeLen) {
  @autoreleasepool {
    if (outCodeBuf && outCodeLen > 0) outCodeBuf[0] = '\0';
    int64_t nowMs = 0;
    if (!MonotonicNowMs(&nowMs)) return -1;
    NSDictionary* req = @{@"deadlineMonotonicMs" : @(nowMs + deadlineOffsetMs), @"timeoutMs" : @(5000)};
    auto dl = ComputeRequestDeadline(req, 5000);
    if (deadlineOffsetMs <= 0 && std::chrono::steady_clock::now() < dl) return -2;
    int fds[2] = {-1, -1};
    CuStdinReader* savedReader = gActiveStdinReader;
    CuStdinReader* tempReader = nullptr;
    if (simulateCancel) {
      if (::pipe(fds) != 0) return -3;
      const char* cancelMsg = "{\"op\":\"cancel\"}\n";
      ssize_t wr = ::write(fds[1], cancelMsg, std::strlen(cancelMsg));
      if (wr < 0) {
        ::close(fds[0]);
        ::close(fds[1]);
        return -4;
      }
      tempReader = new CuStdinReader(fds[0]);
      gActiveStdinReader = tempReader;
    }
    bool cancelled = false;
    bool timedOut = false;
    NSString* code = CheckInputCommitGate(dl, dispatchedAny, &cancelled, &timedOut);
    gActiveStdinReader = savedReader;
    if (tempReader) {
      delete tempReader;
      ::close(fds[0]);
      ::close(fds[1]);
    }
    if (code && outCodeBuf && outCodeLen > 0 && code.UTF8String) {
      std::strncpy(outCodeBuf, code.UTF8String, outCodeLen - 1);
      outCodeBuf[outCodeLen - 1] = '\0';
    }
    return code ? 0 : 1;
  }
}

extern "C" int AideskCuTestBufferedCancel(
    const char* payload,
    size_t payloadLen,
    bool closeWriteEnd) {
  int fds[2];
  if (::pipe(fds) != 0) return -1;
  ssize_t wr = ::write(fds[1], payload, payloadLen);
  if (closeWriteEnd) ::close(fds[1]);
  if (wr < 0 || static_cast<size_t>(wr) != payloadLen) {
    if (!closeWriteEnd) ::close(fds[1]);
    ::close(fds[0]);
    return -2;
  }
  CuStdinReader reader(fds[0]);
  std::string firstLine;
  bool ok = reader.ReadLine(&firstLine);
  bool detected = ok && reader.HasPendingCancelOrEof();
  if (!closeWriteEnd) ::close(fds[1]);
  ::close(fds[0]);
  return detected ? 1 : 0;
}

extern "C" float AideskCuTestComputeAxHintTimeoutSec(int64_t remMs) {
  auto now = std::chrono::steady_clock::now();
  return ComputeAxHintTimeoutSec(now + std::chrono::milliseconds(remMs), now);
}

extern "C" int AideskCuTestResolveWindowPointWithSnapshots(
    const char* reqJson,
    const char* preAxListJson,
    const char* postAxListJson,
    int bundlePid,
    bool hasFocusedHint,
    double fx,
    double fy,
    double fw,
    double fh,
    const char* focusedTitleUtf8,
    bool axTimedOut,
    int64_t remMs,
    double* outX,
    double* outY,
    char* outErrBuf,
    size_t outErrLen,
    int* outWindowListCalls,
    int* outAxCalls) {
  @autoreleasepool {
    if (outErrBuf && outErrLen > 0) outErrBuf[0] = '\0';
    if (outWindowListCalls) *outWindowListCalls = 0;
    if (outAxCalls) *outAxCalls = 0;
    auto parseJson = [](const char* raw) -> id {
      if (!raw) return nil;
      NSData* d = [NSData dataWithBytes:raw length:std::strlen(raw)];
      return [NSJSONSerialization JSONObjectWithData:d options:0 error:nil];
    };
    id reqObj = parseJson(reqJson);
    if (![reqObj isKindOfClass:[NSDictionary class]]) return -1;
    id preObj = parseJson(preAxListJson);
    id postObj = parseJson(postAxListJson);
    NSArray* preList = [preObj isKindOfClass:[NSArray class]] ? (NSArray*)preObj : nil;
    NSArray* postList = [postObj isKindOfClass:[NSArray class]] ? (NSArray*)postObj : nil;
    int listCalls = 0;
    int axCalls = 0;
    CGPoint pt = CGPointZero;
    NSString* err = nil;
    auto dl = std::chrono::steady_clock::now() + std::chrono::milliseconds(remMs);
    bool ok = ResolveWindowPointWithProviders(
        (NSDictionary*)reqObj,
        @"x",
        @"y",
        true,
        dl,
        static_cast<pid_t>(bundlePid),
        [&]() -> NSArray* {
          listCalls++;
          return listCalls == 1 ? preList : postList;
        },
        [&](pid_t,
            std::chrono::steady_clock::time_point,
            CGRect* outFrame,
            NSString** outTitle,
            bool* outTimedOut) -> bool {
          axCalls++;
          if (outTimedOut) *outTimedOut = axTimedOut;
          if (axTimedOut || !hasFocusedHint) return false;
          *outFrame = CGRectMake(fx, fy, fw, fh);
          if (outTitle) {
            *outTitle = focusedTitleUtf8 ? [NSString stringWithUTF8String:focusedTitleUtf8] : nil;
          }
          return true;
        },
        [](CGPoint, uint32_t* outWid, pid_t* outPid) -> bool {
          if (outWid) *outWid = 0;
          if (outPid) *outPid = 0;
          return false;
        },
        &pt,
        &err);
    if (outWindowListCalls) *outWindowListCalls = listCalls;
    if (outAxCalls) *outAxCalls = axCalls;
    if (outX) *outX = pt.x;
    if (outY) *outY = pt.y;
    if (!ok && err && outErrBuf && outErrLen > 0 && err.UTF8String) {
      std::strncpy(outErrBuf, err.UTF8String, outErrLen - 1);
      outErrBuf[outErrLen - 1] = '\0';
    }
    return ok ? 1 : 0;
  }
}

extern "C" int AideskCuTestResolveWindowPointWithHitTest(
    const char* reqJson,
    const char* listJson,
    int bundlePid,
    bool hitTestAvailable,
    uint32_t hitWid,
    int hitPid,
    double* outX,
    double* outY,
    char* outErrBuf,
    size_t outErrLen) {
  @autoreleasepool {
    if (outErrBuf && outErrLen > 0) outErrBuf[0] = '\0';
    auto parseJson = [](const char* raw) -> id {
      if (!raw) return nil;
      NSData* d = [NSData dataWithBytes:raw length:std::strlen(raw)];
      return [NSJSONSerialization JSONObjectWithData:d options:0 error:nil];
    };
    id reqObj = parseJson(reqJson);
    id listObj = parseJson(listJson);
    if (![reqObj isKindOfClass:[NSDictionary class]] ||
        ![listObj isKindOfClass:[NSArray class]]) {
      return -1;
    }
    CGPoint pt = CGPointZero;
    NSString* err = nil;
    auto dl = std::chrono::steady_clock::now() + std::chrono::seconds(5);
    bool ok = ResolveWindowPointWithProviders(
        (NSDictionary*)reqObj,
        @"x",
        @"y",
        true,
        dl,
        static_cast<pid_t>(bundlePid),
        [&]() -> NSArray* { return (NSArray*)listObj; },
        [](pid_t, std::chrono::steady_clock::time_point, CGRect*, NSString**, bool*) -> bool {
          return false;
        },
        [&](CGPoint, uint32_t* outWid, pid_t* outPid) -> bool {
          if (outWid) *outWid = 0;
          if (outPid) *outPid = 0;
          if (!hitTestAvailable) return false;
          if (outWid) *outWid = hitWid;
          if (outPid) *outPid = static_cast<pid_t>(hitPid);
          return true;
        },
        &pt,
        &err);
    if (outX) *outX = pt.x;
    if (outY) *outY = pt.y;
    if (!ok && err && outErrBuf && outErrLen > 0 && err.UTF8String) {
      std::strncpy(outErrBuf, err.UTF8String, outErrLen - 1);
      outErrBuf[outErrLen - 1] = '\0';
    }
    return ok ? 1 : 0;
  }
}

extern "C" int AideskCuTestPointHitsExpectedPid(
    const char* listJson,
    double x,
    double y,
    int expectedPid,
    bool hitTestAvailable,
    uint32_t hitWid,
    int hitPid) {
  @autoreleasepool {
    if (!listJson) return -1;
    NSData* d = [NSData dataWithBytes:listJson length:std::strlen(listJson)];
    id listObj = [NSJSONSerialization JSONObjectWithData:d options:0 error:nil];
    if (![listObj isKindOfClass:[NSArray class]]) return -1;
    bool hit = CheckPointHitsExpectedPid(
        (NSArray*)listObj,
        CGPointMake(x, y),
        static_cast<pid_t>(expectedPid),
        [&](CGPoint, uint32_t* outWid, pid_t* outPid) -> bool {
          if (outWid) *outWid = 0;
          if (outPid) *outPid = 0;
          if (!hitTestAvailable) return false;
          if (outWid) *outWid = hitWid;
          if (outPid) *outPid = static_cast<pid_t>(hitPid);
          return true;
        });
    return hit ? 1 : 0;
  }
}

extern "C" int AideskCuTestSelectTargetWindow(
    const char* candidatesJson,
    int targetPid,
    bool hasFocusedHint,
    double fx,
    double fy,
    double fw,
    double fh,
    const char* focusedTitleUtf8) {
  @autoreleasepool {
    if (!candidatesJson) return -1;
    NSData* data = [NSData dataWithBytes:candidatesJson length:std::strlen(candidatesJson)];
    id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![parsed isKindOfClass:[NSArray class]]) return -1;
    std::vector<WindowCandidateRect> candidates;
    NSUInteger i = 0;
    for (id item in (NSArray*)parsed) {
      if (![item isKindOfClass:[NSDictionary class]]) return -1;
      NSDictionary* d = (NSDictionary*)item;
      double x = 0, y = 0, w = 0, h = 0;
      if (!ExtractFiniteDouble(d[@"x"], &x) || !ExtractFiniteDouble(d[@"y"], &y) ||
          !ExtractFiniteDouble(d[@"w"], &w) || !ExtractFiniteDouble(d[@"h"], &h)) {
        return -1;
      }
      NSString* title = [d[@"title"] isKindOfClass:[NSString class]] ? (NSString*)d[@"title"] : nil;
      NSNumber* pidNum = [d[@"pid"] isKindOfClass:[NSNumber class]] ? (NSNumber*)d[@"pid"] : @(0);
      candidates.push_back(WindowCandidateRect{
          CGRectMake(x, y, w, h),
          title,
          i++,
          static_cast<pid_t>(pidNum.intValue),
      });
    }
    NSString* focusedTitle =
        focusedTitleUtf8 ? [NSString stringWithUTF8String:focusedTitleUtf8] : nil;
    NSUInteger sel = SelectTargetWindowCandidateIndex(
        candidates,
        static_cast<pid_t>(targetPid),
        hasFocusedHint,
        CGRectMake(fx, fy, fw, fh),
        focusedTitle);
    return sel == NSNotFound ? -1 : static_cast<int>(sel);
  }
}

extern "C" int AideskCuTestKeyPlan(
    const char* keyJson,
    bool isHold,
    int64_t remMs,
    uint16_t* outMainCode,
    size_t* outModCount,
    char* outErrBuf,
    size_t outErrLen) {
  @autoreleasepool {
    if (outErrBuf && outErrLen > 0) outErrBuf[0] = '\0';
    NSData* data = [NSData dataWithBytes:keyJson length:std::strlen(keyJson)];
    id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![parsed isKindOfClass:[NSDictionary class]]) return -1;
    KeyPressPlan plan;
    NSString* err = nil;
    auto dl = std::chrono::steady_clock::now() + std::chrono::milliseconds(remMs);
    bool ok = ParsePressOrHoldKeyPlan((NSDictionary*)parsed, isHold, dl, &plan, &err);
    if (outMainCode) *outMainCode = plan.main_code;
    if (outModCount) *outModCount = plan.mods.size();
    if (!ok && outErrBuf && outErrLen > 0 && err.UTF8String) {
      std::strncpy(outErrBuf, err.UTF8String, outErrLen - 1);
      outErrBuf[outErrLen - 1] = '\0';
    }
    return ok ? 1 : 0;
  }
}
#endif

void HandlePressOrHoldKey(NSDictionary* req, bool isHold) {
  id reqId = req[@"id"] ?: @(0);
  auto deadline = ComputeInputDeadline(req);
  if (!CheckInputPreflightAndDeadline(reqId, deadline)) return;

  KeyPressPlan plan;
  NSString* planErr = nil;
  if (!ParsePressOrHoldKeyPlan(req, isHold, deadline, &plan, &planErr)) {
    NSMutableDictionary* resp = [NSMutableDictionary dictionaryWithDictionary:@{
      @"id" : reqId,
      @"ok" : @(false),
      @"code" : planErr ?: @"unsupported_key",
    }];
    if ([planErr isEqualToString:@"deadline_exceeded"]) resp[@"timedOut"] = @(true);
    WriteJsonLine(resp);
    return;
  }

  CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStatePrivate);
  struct PairedKeyEvents {
    CGEventFlags flag = 0;
    CGEventRef down = nullptr;
    CGEventRef up = nullptr;
  };
  std::vector<PairedKeyEvents> modEvents;
  modEvents.reserve(plan.mods.size());
  CGEventFlags activeFlags = 0;
  bool allocOk = true;
  for (const auto& [f, c] : plan.mods) {
    activeFlags |= f;
    PairedKeyEvents pair;
    pair.flag = f;
    pair.down = CGEventCreateKeyboardEvent(src, c, true);
    pair.up = CGEventCreateKeyboardEvent(src, c, false);
    if (!pair.down || !pair.up) {
      if (pair.down) CFRelease(pair.down);
      if (pair.up) CFRelease(pair.up);
      allocOk = false;
      break;
    }
    CGEventSetFlags(pair.down, activeFlags);
    CGEventSetFlags(pair.up, activeFlags & ~f);
    modEvents.push_back(pair);
  }
  CGEventRef mainDown = allocOk ? CGEventCreateKeyboardEvent(src, plan.main_code, true) : nullptr;
  CGEventRef mainUp = allocOk ? CGEventCreateKeyboardEvent(src, plan.main_code, false) : nullptr;
  if (!allocOk || !mainDown || !mainUp) {
    if (mainDown) CFRelease(mainDown);
    if (mainUp) CFRelease(mainUp);
    for (auto& pair : modEvents) {
      CFRelease(pair.down);
      CFRelease(pair.up);
    }
    if (src) CFRelease(src);
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"cgevent_key_create_failed"});
    return;
  }
  CGEventSetFlags(mainDown, activeFlags);
  CGEventSetFlags(mainUp, activeFlags);

  if (!CheckAndWriteCommitGateFailure(reqId, deadline, false)) {
    CFRelease(mainDown);
    CFRelease(mainUp);
    for (auto& pair : modEvents) {
      CFRelease(pair.down);
      CFRelease(pair.up);
    }
    if (src) CFRelease(src);
    return;
  }
  // All keyDown and keyUp events are now pre-allocated; post downs and guarantee reverse ups.
  for (const auto& pair : modEvents) {
    CGEventPost(kCGHIDEventTap, pair.down);
  }
  CGEventPost(kCGHIDEventTap, mainDown);

  NSString* failCode = nil;
  bool cancelled = false;
  if (isHold && plan.hold_ms > 0) {
    auto waitUntil = std::min(
        deadline,
        std::chrono::steady_clock::now() + std::chrono::milliseconds(plan.hold_ms));
    while (std::chrono::steady_clock::now() < waitUntil) {
      if (IsStdinReadableOrClosed()) {
        cancelled = true;
        failCode = @"direct_input_partial_delivery";
        break;
      }
      auto rem = std::chrono::duration_cast<std::chrono::milliseconds>(
                     waitUntil - std::chrono::steady_clock::now())
                     .count();
      if (rem <= 0) break;
      useconds_t sleepUs = static_cast<useconds_t>(std::min<int64_t>(rem, 10) * 1000);
      usleep(sleepUs);
    }
    if (!failCode && std::chrono::steady_clock::now() >= deadline) {
      failCode = @"direct_input_partial_delivery";
    }
  }

  // Always release main key and modifiers in reverse order using pre-allocated events.
  CGEventPost(kCGHIDEventTap, mainUp);
  for (auto it = modEvents.rbegin(); it != modEvents.rend(); ++it) {
    CGEventPost(kCGHIDEventTap, it->up);
  }
  CFRelease(mainDown);
  CFRelease(mainUp);
  for (auto& pair : modEvents) {
    CFRelease(pair.down);
    CFRelease(pair.up);
  }
  if (src) CFRelease(src);

  if (failCode) {
    NSMutableDictionary* resp = [NSMutableDictionary dictionaryWithDictionary:@{
      @"id" : reqId,
      @"ok" : @(false),
      @"code" : failCode,
    }];
    if (cancelled) resp[@"cancelled"] = @(true);
    if (std::chrono::steady_clock::now() >= deadline) resp[@"timedOut"] = @(true);
    WriteJsonLine(resp);
    return;
  }
  WriteJsonLine(@{@"id" : reqId, @"ok" : @(true)});
}

void HandleMove(NSDictionary* req) {
  id reqId = req[@"id"] ?: @(0);
  auto deadline = ComputeInputDeadline(req);
  if (!CheckInputPreflightAndDeadline(reqId, deadline)) return;
  CGPoint pt = CGPointZero;
  NSString* coordErr = nil;
  if (!ResolveScreenPointForRequest(req, @"x", @"y", false, deadline, &pt, &coordErr)) {
    NSMutableDictionary* resp = [NSMutableDictionary dictionaryWithDictionary:@{
      @"id" : reqId,
      @"ok" : @(false),
      @"code" : coordErr ?: @"invalid_coordinates",
    }];
    if ([coordErr isEqualToString:@"deadline_exceeded"]) resp[@"timedOut"] = @(true);
    WriteJsonLine(resp);
    return;
  }
  CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStatePrivate);
  CGEventRef ev = CGEventCreateMouseEvent(src, kCGEventMouseMoved, pt, kCGMouseButtonLeft);
  if (src) CFRelease(src);
  if (!ev) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"cgevent_mouse_create_failed"});
    return;
  }
  if (!CheckAndWriteCommitGateFailure(reqId, deadline, false)) {
    CFRelease(ev);
    return;
  }
  CGEventSetFlags(ev, 0);
  CGEventPost(kCGHIDEventTap, ev);
  CFRelease(ev);
  WriteJsonLine(@{@"id" : reqId, @"ok" : @(true)});
}

void HandleMouseButtonEdge(NSDictionary* req, bool isDown) {
  id reqId = req[@"id"] ?: @(0);
  auto deadline = ComputeInputDeadline(req);
  if (!CheckInputPreflightAndDeadline(reqId, deadline)) return;
  CGMouseButton btn = kCGMouseButtonLeft;
  CGEventType downType = kCGEventLeftMouseDown;
  CGEventType upType = kCGEventLeftMouseUp;
  CGEventType dragType = kCGEventLeftMouseDragged;
  if (!ParseMouseButtonSpec(req[@"button"] ?: req[@"mouse_button"], &btn, &downType, &upType, &dragType)) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"invalid_mouse_button"});
    return;
  }
  CGPoint pt = CGPointZero;
  if ((req[@"x"] && req[@"x"] != (id)kCFNull) || (req[@"y"] && req[@"y"] != (id)kCFNull)) {
    NSString* coordErr = nil;
    if (!ResolveScreenPointForRequest(req, @"x", @"y", isDown, deadline, &pt, &coordErr)) {
      NSMutableDictionary* resp = [NSMutableDictionary dictionaryWithDictionary:@{
        @"id" : reqId,
        @"ok" : @(false),
        @"code" : coordErr ?: @"invalid_coordinates",
      }];
      if ([coordErr isEqualToString:@"deadline_exceeded"]) resp[@"timedOut"] = @(true);
      WriteJsonLine(resp);
      return;
    }
  } else if (!CurrentCursorLocation(&pt)) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"cursor_position_unavailable"});
    return;
  }
  int clickState = 1;
  id rawState = req[@"clickState"] ?: req[@"clicks"];
  if (rawState && rawState != (id)kCFNull) {
    double s = 1.0;
    if (!ExtractFiniteDouble(rawState, &s) || s < 1.0 || s > 3.0) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"invalid_click_count"});
      return;
    }
    clickState = static_cast<int>(std::llround(s));
  }
  CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStatePrivate);
  CGEventRef ev = CGEventCreateMouseEvent(src, isDown ? downType : upType, pt, btn);
  if (src) CFRelease(src);
  if (!ev) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"cgevent_mouse_create_failed"});
    return;
  }
  if (!CheckAndWriteCommitGateFailure(reqId, deadline, false)) {
    CFRelease(ev);
    return;
  }
  CGEventSetFlags(ev, 0);
  CGEventSetIntegerValueField(ev, kCGMouseEventClickState, clickState);
  CGEventPost(kCGHIDEventTap, ev);
  CFRelease(ev);
  WriteJsonLine(@{@"id" : reqId, @"ok" : @(true)});
}

void HandleScroll(NSDictionary* req) {
  id reqId = req[@"id"] ?: @(0);
  auto deadline = ComputeInputDeadline(req);
  if (!CheckInputPreflightAndDeadline(reqId, deadline)) return;

  bool hasPt = (req[@"x"] && req[@"x"] != (id)kCFNull) || (req[@"y"] && req[@"y"] != (id)kCFNull);
  CGPoint pt = CGPointZero;
  if (hasPt) {
    NSString* coordErr = nil;
    if (!ResolveScreenPointForRequest(req, @"x", @"y", false, deadline, &pt, &coordErr)) {
      NSMutableDictionary* resp = [NSMutableDictionary dictionaryWithDictionary:@{
        @"id" : reqId,
        @"ok" : @(false),
        @"code" : coordErr ?: @"invalid_coordinates",
      }];
      if ([coordErr isEqualToString:@"deadline_exceeded"]) resp[@"timedOut"] = @(true);
      WriteJsonLine(resp);
      return;
    }
  }

  double dx = 0.0;
  double dy = 0.0;
  id rawDx = req[@"deltaX"] ?: req[@"dx"];
  id rawDy = req[@"deltaY"] ?: req[@"dy"];
  if ((rawDx && rawDx != (id)kCFNull) || (rawDy && rawDy != (id)kCFNull)) {
    if (rawDx && rawDx != (id)kCFNull && !ExtractFiniteDouble(rawDx, &dx)) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"invalid_scroll_args"});
      return;
    }
    if (rawDy && rawDy != (id)kCFNull && !ExtractFiniteDouble(rawDy, &dy)) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"invalid_scroll_args"});
      return;
    }
  } else {
    NSString* dir = [req[@"direction"] isKindOfClass:[NSString class]]
                        ? [(NSString*)req[@"direction"] lowercaseString]
                        : @"down";
    double amount = 3.0;
    if (req[@"amount"] && req[@"amount"] != (id)kCFNull) {
      if (!ExtractFiniteDouble(req[@"amount"], &amount) || amount < 0.0) {
        WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"invalid_scroll_args"});
        return;
      }
    }
    if ([dir isEqualToString:@"up"]) {
      dy = amount;
    } else if ([dir isEqualToString:@"down"]) {
      dy = -amount;
    } else if ([dir isEqualToString:@"left"]) {
      dx = amount;
    } else if ([dir isEqualToString:@"right"]) {
      dx = -amount;
    } else {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"invalid_scroll_args"});
      return;
    }
  }

  NSString* unitStr = [req[@"unit"] isKindOfClass:[NSString class]]
                          ? [(NSString*)req[@"unit"] lowercaseString]
                          : @"line";
  CGScrollEventUnit unit = [unitStr isEqualToString:@"pixel"]
                               ? kCGScrollEventUnitPixel
                               : kCGScrollEventUnitLine;
  int32_t wheel1 = static_cast<int32_t>(std::clamp(std::llround(dy), -10000LL, 10000LL));
  int32_t wheel2 = static_cast<int32_t>(std::clamp(std::llround(dx), -10000LL, 10000LL));

  CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStatePrivate);
  CGEventRef ev = CGEventCreateScrollWheelEvent2(src, unit, 2, wheel1, wheel2, 0);
  if (!ev) {
    if (src) CFRelease(src);
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"cgevent_scroll_create_failed"});
    return;
  }
  if (!CheckAndWriteCommitGateFailure(reqId, deadline, false)) {
    CFRelease(ev);
    if (src) CFRelease(src);
    return;
  }
  bool dispatchedAny = false;
  if (hasPt) {
    CGEventRef moveEv = CGEventCreateMouseEvent(src, kCGEventMouseMoved, pt, kCGMouseButtonLeft);
    if (moveEv) {
      CGEventSetFlags(moveEv, 0);
      CGEventPost(kCGHIDEventTap, moveEv);
      CFRelease(moveEv);
      dispatchedAny = true;
    }
  }
  if (src) CFRelease(src);
  if (dispatchedAny && !CheckAndWriteCommitGateFailure(reqId, deadline, true)) {
    CFRelease(ev);
    return;
  }
  CGEventSetFlags(ev, 0);
  if (hasPt) CGEventSetLocation(ev, pt);
  CGEventPost(kCGHIDEventTap, ev);
  CFRelease(ev);
  WriteJsonLine(@{@"id" : reqId, @"ok" : @(true)});
}

void HandleDrag(NSDictionary* req) {
  id reqId = req[@"id"] ?: @(0);
  auto deadline = ComputeInputDeadline(req);
  if (!CheckInputPreflightAndDeadline(reqId, deadline)) return;

  NSString* fxKey = req[@"from_x"] ? @"from_x" : (req[@"startX"] ? @"startX" : @"start_x");
  NSString* fyKey = req[@"from_y"] ? @"from_y" : (req[@"startY"] ? @"startY" : @"start_y");
  NSString* txKey = req[@"to_x"] ? @"to_x" : (req[@"endX"] ? @"endX" : @"end_x");
  NSString* tyKey = req[@"to_y"] ? @"to_y" : (req[@"endY"] ? @"endY" : @"end_y");

  CGPoint startPt = CGPointZero;
  CGPoint endPt = CGPointZero;
  NSString* errCode = nil;
  if (!ResolveScreenPointForRequest(req, fxKey, fyKey, true, deadline, &startPt, &errCode) ||
      !ResolveScreenPointForRequest(req, txKey, tyKey, false, deadline, &endPt, &errCode)) {
    NSMutableDictionary* resp = [NSMutableDictionary dictionaryWithDictionary:@{
      @"id" : reqId,
      @"ok" : @(false),
      @"code" : errCode ?: @"invalid_coordinates",
    }];
    if ([errCode isEqualToString:@"deadline_exceeded"]) resp[@"timedOut"] = @(true);
    WriteJsonLine(resp);
    return;
  }
  CGMouseButton btn = kCGMouseButtonLeft;
  CGEventType downType = kCGEventLeftMouseDown;
  CGEventType upType = kCGEventLeftMouseUp;
  CGEventType dragType = kCGEventLeftMouseDragged;
  if (!ParseMouseButtonSpec(req[@"button"] ?: req[@"mouse_button"], &btn, &downType, &upType, &dragType)) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"invalid_mouse_button"});
    return;
  }

  CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStatePrivate);
  // Pre-allocate both down and up events before posting mouseDown so mouseUp can never fail to allocate.
  CGEventRef downEv = CGEventCreateMouseEvent(src, downType, startPt, btn);
  CGEventRef upEv = CGEventCreateMouseEvent(src, upType, endPt, btn);
  if (!downEv || !upEv) {
    if (downEv) CFRelease(downEv);
    if (upEv) CFRelease(upEv);
    if (src) CFRelease(src);
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"cgevent_mouse_create_failed"});
    return;
  }
  if (!CheckAndWriteCommitGateFailure(reqId, deadline, false)) {
    CFRelease(downEv);
    CFRelease(upEv);
    if (src) CFRelease(src);
    return;
  }
  CGEventRef moveEv = CGEventCreateMouseEvent(src, kCGEventMouseMoved, startPt, kCGMouseButtonLeft);
  if (moveEv) {
    CGEventSetFlags(moveEv, 0);
    CGEventPost(kCGHIDEventTap, moveEv);
    CFRelease(moveEv);
  }
  CGEventSetFlags(downEv, 0);
  CGEventPost(kCGHIDEventTap, downEv);
  CFRelease(downEv);

  constexpr int kSteps = 4;
  CGPoint lastPt = startPt;
  NSString* failCode = nil;
  bool cancelled = false;
  for (int i = 1; i <= kSteps; ++i) {
    if (IsStdinReadableOrClosed()) {
      cancelled = true;
      failCode = @"direct_input_partial_delivery";
      break;
    }
    if (std::chrono::steady_clock::now() >= deadline) {
      failCode = @"direct_input_partial_delivery";
      break;
    }
    double t = static_cast<double>(i) / static_cast<double>(kSteps);
    CGPoint p = CGPointMake(
        startPt.x + (endPt.x - startPt.x) * t,
        startPt.y + (endPt.y - startPt.y) * t);
    CGEventRef dragEv = CGEventCreateMouseEvent(src, dragType, p, btn);
    if (!dragEv) {
      failCode = @"direct_input_partial_delivery";
      break;
    }
    CGEventSetFlags(dragEv, 0);
    CGEventPost(kCGHIDEventTap, dragEv);
    CFRelease(dragEv);
    lastPt = p;
  }

  // Always post the pre-allocated mouseUp so button is never left held down.
  if (failCode) CGEventSetLocation(upEv, lastPt);
  CGEventSetFlags(upEv, 0);
  CGEventPost(kCGHIDEventTap, upEv);
  CFRelease(upEv);
  if (src) CFRelease(src);
  if (failCode) {
    NSMutableDictionary* resp = [NSMutableDictionary dictionaryWithDictionary:@{
      @"id" : reqId,
      @"ok" : @(false),
      @"code" : failCode,
    }];
    if (cancelled) resp[@"cancelled"] = @(true);
    if (std::chrono::steady_clock::now() >= deadline) resp[@"timedOut"] = @(true);
    WriteJsonLine(resp);
    return;
  }
  WriteJsonLine(@{@"id" : reqId, @"ok" : @(true)});
}

}  // namespace

bool IsCuServerInvocation(int argc, char* argv[]) {
  return argc == 2 && argv != nullptr && argv[1] != nullptr &&
         std::strcmp(argv[1], kCuServerFlag) == 0;
}

// ---------- Native Screenshot Handler (ScreenCaptureKit macOS 14+ / CG fallback macOS 12+) ----------

bool ExtractFiniteDoubleValue(id val, double* out) {
  if (![val isKindOfClass:[NSNumber class]]) return false;
  CFTypeRef ref = (__bridge CFTypeRef)val;
  if (CFGetTypeID(ref) == CFBooleanGetTypeID()) return false;
  double d = [(NSNumber*)val doubleValue];
  if (!std::isfinite(d)) return false;
  *out = d;
  return true;
}

bool ValidateAndClampScreenshotRegion(
    NSDictionary* regionDict,
    double imgW,
    double imgH,
    CGRect* outRect,
    NSString** outCode) {
  if (!regionDict || ![regionDict isKindOfClass:[NSDictionary class]]) {
    if (outCode) *outCode = @"invalid_region";
    return false;
  }
  double x = 0, y = 0, w = 0, h = 0;
  if (!ExtractFiniteDoubleValue(regionDict[@"x"], &x) ||
      !ExtractFiniteDoubleValue(regionDict[@"y"], &y) ||
      !ExtractFiniteDoubleValue(regionDict[@"width"], &w) ||
      !ExtractFiniteDoubleValue(regionDict[@"height"], &h)) {
    if (outCode) *outCode = @"invalid_region";
    return false;
  }
  if (w <= 0.0 || h <= 0.0 || x < 0.0 || y < 0.0) {
    if (outCode) *outCode = @"invalid_region";
    return false;
  }
  if (imgW <= 0.0 || imgH <= 0.0 || x + w > imgW || y + h > imgH) {
    if (outCode) *outCode = @"invalid_region";
    return false;
  }
  *outRect = CGRectMake(std::floor(x), std::floor(y), std::ceil(w), std::ceil(h));
  if (outRect->origin.x + outRect->size.width > imgW) {
    outRect->size.width = imgW - outRect->origin.x;
  }
  if (outRect->origin.y + outRect->size.height > imgH) {
    outRect->size.height = imgH - outRect->origin.y;
  }
  if (outRect->size.width <= 0.0 || outRect->size.height <= 0.0) {
    if (outCode) *outCode = @"invalid_region";
    return false;
  }
  return true;
}

bool EncodeCgImageForScreenshot(
    CGImageRef srcImage,
    NSString* formatRaw,
    int quality,
    int maxWidth,
    NSData** outData,
    NSString** outMime,
    int* outWidth,
    int* outHeight,
    NSString** outCode) {
  if (!srcImage) {
    if (outCode) *outCode = @"screenshot_capture_failed";
    return false;
  }
  NSString* fmt = formatRaw.length > 0 ? formatRaw.lowercaseString : @"jpeg";
  CFStringRef uti = nullptr;
  NSString* mime = nil;
  bool isJpeg = false;
  if ([fmt isEqualToString:@"jpeg"] || [fmt isEqualToString:@"jpg"]) {
    uti = CFSTR("public.jpeg");
    mime = @"image/jpeg";
    isJpeg = true;
  } else if ([fmt isEqualToString:@"png"]) {
    uti = CFSTR("public.png");
    mime = @"image/png";
  } else {
    if (outCode) *outCode = @"invalid_image_format";
    return false;
  }
  int clampedQuality = std::clamp(quality, 1, 100);
  size_t srcW = CGImageGetWidth(srcImage);
  size_t srcH = CGImageGetHeight(srcImage);
  if (srcW == 0 || srcH == 0) {
    if (outCode) *outCode = @"screenshot_capture_failed";
    return false;
  }

  CGImageRef imgToEncode = srcImage;
  CGImageRef scaledRef = nullptr;
  size_t finalW = srcW;
  size_t finalH = srcH;
  if (maxWidth > 0 && static_cast<size_t>(maxWidth) < srcW) {
    finalW = static_cast<size_t>(maxWidth);
    finalH = std::max<size_t>(
        1,
        static_cast<size_t>(std::llround(static_cast<double>(srcH) * static_cast<double>(finalW) /
                                        static_cast<double>(srcW))));
    CGColorSpaceRef colorSpace = CGColorSpaceCreateDeviceRGB();
    CGContextRef ctx = CGBitmapContextCreate(
        nullptr,
        finalW,
        finalH,
        8,
        0,
        colorSpace,
        static_cast<uint32_t>(kCGImageAlphaPremultipliedLast) |
            static_cast<uint32_t>(kCGBitmapByteOrder32Big));
    if (colorSpace) CGColorSpaceRelease(colorSpace);
    if (ctx) {
      CGContextSetInterpolationQuality(ctx, kCGInterpolationMedium);
      CGContextDrawImage(ctx, CGRectMake(0, 0, static_cast<CGFloat>(finalW), static_cast<CGFloat>(finalH)), srcImage);
      scaledRef = CGBitmapContextCreateImage(ctx);
      CGContextRelease(ctx);
      if (scaledRef) {
        imgToEncode = scaledRef;
      }
    }
  }

  NSMutableData* destData = [NSMutableData data];
  CGImageDestinationRef dest =
      CGImageDestinationCreateWithData((__bridge CFMutableDataRef)destData, uti, 1, nullptr);
  if (!dest) {
    if (scaledRef) CGImageRelease(scaledRef);
    if (outCode) *outCode = @"screenshot_encode_failed";
    return false;
  }
  NSDictionary* props = isJpeg
      ? @{(__bridge id)kCGImageDestinationLossyCompressionQuality : @(static_cast<double>(clampedQuality) / 100.0)}
      : @{};
  CGImageDestinationAddImage(dest, imgToEncode, (__bridge CFDictionaryRef)props);
  bool finalized = CGImageDestinationFinalize(dest);
  CFRelease(dest);
  if (scaledRef) CGImageRelease(scaledRef);
  if (!finalized || destData.length == 0) {
    if (outCode) *outCode = @"screenshot_encode_failed";
    return false;
  }
  if (outData) *outData = destData;
  if (outMime) *outMime = mime;
  if (outWidth) *outWidth = static_cast<int>(finalW);
  if (outHeight) *outHeight = static_cast<int>(finalH);
  return true;
}

struct DisplaySelectionResult {
  bool ok = false;
  CGDirectDisplayID display_id = kCGNullDirectDisplay;
  bool explicit_selection = false;
  const char* error_code = nullptr;
};

DisplaySelectionResult SelectDisplayFromList(
    id rawDisplay,
    const std::vector<CGDirectDisplayID>& activeDisplays,
    CGDirectDisplayID mainDisplayId,
    bool enumOk) {
  bool isExplicit = (rawDisplay && rawDisplay != (id)kCFNull);
  if (!isExplicit) {
    if (enumOk && !activeDisplays.empty()) {
      for (CGDirectDisplayID d : activeDisplays) {
        if (d == mainDisplayId) {
          return {true, d, false, nullptr};
        }
      }
      if (mainDisplayId != kCGNullDirectDisplay) {
        return {true, mainDisplayId, false, nullptr};
      }
      return {true, activeDisplays[0], false, nullptr};
    }
    if (mainDisplayId != kCGNullDirectDisplay) {
      return {true, mainDisplayId, false, nullptr};
    }
    return {false, kCGNullDirectDisplay, false, "display_unavailable"};
  }
  double numericVal = 0;
  if (!ExtractFiniteDoubleValue(rawDisplay, &numericVal) || numericVal < 0.0 ||
      std::floor(numericVal) != numericVal ||
      numericVal > static_cast<double>(std::numeric_limits<uint32_t>::max())) {
    return {false, kCGNullDirectDisplay, true, "invalid_display"};
  }
  uint64_t val = static_cast<uint64_t>(numericVal);
  if (val > std::numeric_limits<uint32_t>::max()) {
    return {false, kCGNullDirectDisplay, true, "invalid_display"};
  }
  if (!enumOk || activeDisplays.empty()) {
    return {false, kCGNullDirectDisplay, true, "display_unavailable"};
  }
  CGDirectDisplayID targetId = static_cast<CGDirectDisplayID>(val);
  for (CGDirectDisplayID d : activeDisplays) {
    if (d == targetId) {
      return {true, d, true, nullptr};
    }
  }
  if (val < activeDisplays.size()) {
    return {true, activeDisplays[static_cast<size_t>(val)], true, nullptr};
  }
  return {false, kCGNullDirectDisplay, true, "invalid_display"};
}

bool ActiveDisplaysInclude(CGDirectDisplayID targetDisplayId) {
  if (targetDisplayId == kCGNullDirectDisplay) return false;
  uint32_t displayCount = 0;
  if (CGGetActiveDisplayList(0, nullptr, &displayCount) != kCGErrorSuccess || displayCount == 0) {
    return false;
  }
  std::vector<CGDirectDisplayID> displays(displayCount);
  if (CGGetActiveDisplayList(displayCount, displays.data(), &displayCount) != kCGErrorSuccess ||
      displayCount == 0) {
    return false;
  }
  displays.resize(displayCount);
  return std::find(displays.begin(), displays.end(), targetDisplayId) != displays.end();
}

CGDirectDisplayID MatchSckDisplayId(
    const std::vector<CGDirectDisplayID>& sckDisplayIds,
    CGDirectDisplayID targetDisplayId,
    bool explicitSelection) {
  for (CGDirectDisplayID d : sckDisplayIds) {
    if (d == targetDisplayId) {
      return d;
    }
  }
  if (explicitSelection) {
    return kCGNullDirectDisplay;
  }
  return sckDisplayIds.empty() ? kCGNullDirectDisplay : sckDisplayIds[0];
}

DisplaySelectionResult ResolveDisplaySelection(id rawDisplay) {
  uint32_t displayCount = 0;
  std::vector<CGDirectDisplayID> displays;
  bool enumOk = false;
  if (CGGetActiveDisplayList(0, nullptr, &displayCount) == kCGErrorSuccess && displayCount > 0) {
    displays.resize(displayCount);
    if (CGGetActiveDisplayList(displayCount, displays.data(), &displayCount) == kCGErrorSuccess &&
        displayCount > 0) {
      displays.resize(displayCount);
      enumOk = true;
    } else {
      displays.clear();
    }
  }
  return SelectDisplayFromList(rawDisplay, displays, CGMainDisplayID(), enumOk);
}

struct API_AVAILABLE(macos(14.0)) SckShareableState {
  std::mutex mu;
  SCShareableContent* content = nil;
  bool completed = false;
  dispatch_semaphore_t sem = nullptr;
};

struct SckImageState {
  std::mutex mu;
  CGImageRef image = nullptr;
  bool completed = false;
  dispatch_semaphore_t sem = nullptr;

  ~SckImageState() {
    if (image) {
      CGImageRelease(image);
      image = nullptr;
    }
  }
};

API_AVAILABLE(macos(14.0))
CGImageRef CaptureImageWithScreenCaptureKit(
    uint32_t targetWindowId,
    CGDirectDisplayID targetDisplayId,
    bool explicitDisplaySelection,
    std::chrono::steady_clock::time_point deadline,
    bool* outTimedOut,
    bool* outDisplayUnavailable) {
  if (outTimedOut) *outTimedOut = false;
  if (outDisplayUnavailable) *outDisplayUnavailable = false;
  if (NSClassFromString(@"SCScreenshotManager") == Nil ||
      NSClassFromString(@"SCShareableContent") == Nil) {
    return nullptr;
  }
  auto remNs = [&]() -> int64_t {
    auto ns = std::chrono::duration_cast<std::chrono::nanoseconds>(
                  deadline - std::chrono::steady_clock::now())
                  .count();
    return ns > 0 ? ns : 0;
  };
  int64_t waitNs = remNs();
  if (waitNs <= 0) {
    if (outTimedOut) *outTimedOut = true;
    return nullptr;
  }

  auto shareState = std::make_shared<SckShareableState>();
  shareState->sem = dispatch_semaphore_create(0);
  [SCShareableContent
      getShareableContentExcludingDesktopWindows:YES
                             onScreenWindowsOnly:YES
                               completionHandler:^(SCShareableContent* content, NSError* error) {
                                 (void)error;
                                 dispatch_semaphore_t semToSignal = nullptr;
                                 {
                                   std::lock_guard<std::mutex> lock(shareState->mu);
                                   if (!shareState->completed) {
                                     shareState->content = content;
                                     shareState->completed = true;
                                   }
                                   semToSignal = shareState->sem;
                                 }
                                 if (semToSignal) dispatch_semaphore_signal(semToSignal);
                               }];

  if (dispatch_semaphore_wait(shareState->sem, dispatch_time(DISPATCH_TIME_NOW, waitNs)) != 0) {
    if (outTimedOut) *outTimedOut = true;
    return nullptr;
  }
  SCShareableContent* shareable = nil;
  {
    std::lock_guard<std::mutex> lock(shareState->mu);
    shareable = shareState->content;
  }
  if (!shareable) return nullptr;

  SCContentFilter* filter = nil;
  SCStreamConfiguration* config = [[SCStreamConfiguration alloc] init];
  config.showsCursor = NO;

  if (targetWindowId > 0) {
    SCWindow* matchedWin = nil;
    for (SCWindow* w in shareable.windows) {
      if (w.windowID == targetWindowId) {
        matchedWin = w;
        break;
      }
    }
    if (!matchedWin) return nullptr;
    filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:matchedWin];
    CGFloat scale = 1.0;
    for (SCDisplay* d in shareable.displays) {
      if (CGRectIntersectsRect(d.frame, matchedWin.frame)) {
        CGDisplayModeRef mode = CGDisplayCopyDisplayMode(d.displayID);
        if (mode) {
          size_t logicalW = CGDisplayModeGetWidth(mode);
          size_t pixelW = CGDisplayModeGetPixelWidth(mode);
          CGDisplayModeRelease(mode);
          if (logicalW > 0 && pixelW > logicalW) {
            scale = static_cast<CGFloat>(pixelW) / static_cast<CGFloat>(logicalW);
          }
        }
        break;
      }
    }
    config.width = std::max<size_t>(1, static_cast<size_t>(std::llround(matchedWin.frame.size.width * scale)));
    config.height = std::max<size_t>(1, static_cast<size_t>(std::llround(matchedWin.frame.size.height * scale)));
  } else {
    std::vector<CGDirectDisplayID> sckIds;
    sckIds.reserve(shareable.displays.count);
    for (SCDisplay* d in shareable.displays) {
      sckIds.push_back(d.displayID);
    }
    CGDirectDisplayID chosenId =
        MatchSckDisplayId(sckIds, targetDisplayId, explicitDisplaySelection);
    if (chosenId == kCGNullDirectDisplay) {
      if (explicitDisplaySelection && outDisplayUnavailable) {
        *outDisplayUnavailable = true;
      }
      return nullptr;
    }
    SCDisplay* matchedDisplay = nil;
    for (SCDisplay* d in shareable.displays) {
      if (d.displayID == chosenId) {
        matchedDisplay = d;
        break;
      }
    }
    if (!matchedDisplay) return nullptr;
    filter = [[SCContentFilter alloc] initWithDisplay:matchedDisplay excludingWindows:@[]];
    CGDisplayModeRef mode = CGDisplayCopyDisplayMode(matchedDisplay.displayID);
    size_t pixelW = matchedDisplay.width;
    size_t pixelH = matchedDisplay.height;
    if (mode) {
      size_t pw = CGDisplayModeGetPixelWidth(mode);
      size_t ph = CGDisplayModeGetPixelHeight(mode);
      CGDisplayModeRelease(mode);
      if (pw > 0 && ph > 0) {
        pixelW = pw;
        pixelH = ph;
      }
    }
    config.width = std::max<size_t>(1, pixelW);
    config.height = std::max<size_t>(1, pixelH);
  }

  waitNs = remNs();
  if (waitNs <= 0) {
    if (outTimedOut) *outTimedOut = true;
    return nullptr;
  }

  auto imgState = std::make_shared<SckImageState>();
  imgState->sem = dispatch_semaphore_create(0);
  [SCScreenshotManager
      captureImageWithFilter:filter
               configuration:config
           completionHandler:^(CGImageRef sampleBufferImage, NSError* error) {
             (void)error;
             dispatch_semaphore_t semToSignal = nullptr;
             {
               std::lock_guard<std::mutex> lock(imgState->mu);
               if (!imgState->completed) {
                 if (sampleBufferImage) {
                   imgState->image = CGImageRetain(sampleBufferImage);
                 }
                 imgState->completed = true;
               }
               semToSignal = imgState->sem;
             }
             if (semToSignal) dispatch_semaphore_signal(semToSignal);
           }];

  if (dispatch_semaphore_wait(imgState->sem, dispatch_time(DISPATCH_TIME_NOW, waitNs)) != 0) {
    if (outTimedOut) *outTimedOut = true;
    return nullptr;
  }
  CGImageRef outImg = nullptr;
  {
    std::lock_guard<std::mutex> lock(imgState->mu);
    if (imgState->image) {
      outImg = CGImageRetain(imgState->image);
    }
  }
  return outImg;
}

CGImageRef CaptureImageLegacy(uint32_t targetWindowId, CGDirectDisplayID targetDisplayId) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  if (targetWindowId > 0) {
    return CGWindowListCreateImage(
        CGRectNull,
        kCGWindowListOptionIncludingWindow,
        targetWindowId,
        kCGWindowImageBoundsIgnoreFraming | kCGWindowImageBestResolution);
  }
  return CGDisplayCreateImage(targetDisplayId);
#pragma clang diagnostic pop
}

void HandleScreenshot(NSDictionary* req) {
  id reqId = req[@"id"] ?: @(0);
  if (!CGPreflightScreenCaptureAccess()) {
    WriteJsonLine(@{
      @"id" : reqId,
      @"ok" : @(false),
      @"code" : @"macos_screen_recording_denied",
      @"detail" : @"Screen Recording permission is not granted for aiDesk.to.",
    });
    return;
  }

  auto deadline = ComputeRequestDeadline(req, 5000);
  NSString* reqApp = [req[@"app"] isKindOfClass:[NSString class]] ? [(NSString*)req[@"app"] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] : nil;
  NSString* resolvedApp = reqApp;
  NSString* resolvedBundleId = nil;
  uint32_t targetWindowId = 0;
  CGDirectDisplayID targetDisplayId = CGMainDisplayID();
  bool explicitDisplaySelection = false;

  if (reqApp.length > 0) {
    pid_t pid = ResolveTargetAppPid(reqApp, &resolvedApp, deadline);
    if (pid <= 0) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"window_not_found"});
      return;
    }
    resolvedBundleId = BundleIdForPid(pid);
    CGRect focusedFrame = CGRectZero;
    bool timedOutHint = false;
    bool hasFocusedHint = QueryAxFocusedWindowHint(pid, deadline, &focusedFrame, nullptr, &timedOutHint);
    if (std::chrono::steady_clock::now() >= deadline) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"deadline_exceeded", @"timedOut" : @(true)});
      return;
    }
    CFArrayRef list = CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID);
    NSArray* arr = list ? CFBridgingRelease(list) : @[];
    SelectedScreenshotWindow sel = SelectLargestInteractiveWindowForPid(arr, pid, hasFocusedHint, focusedFrame);
    if (sel.window_id == 0) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"window_not_found"});
      return;
    }
    targetWindowId = sel.window_id;
  } else {
    id rawDisplay = req[@"display"] ?: req[@"screen"];
    DisplaySelectionResult sel = ResolveDisplaySelection(rawDisplay);
    if (!sel.ok || sel.display_id == kCGNullDirectDisplay) {
      WriteJsonLine(@{
        @"id" : reqId,
        @"ok" : @(false),
        @"code" : [NSString stringWithUTF8String:(sel.error_code ?: "invalid_display")],
      });
      return;
    }
    targetDisplayId = sel.display_id;
    explicitDisplaySelection = sel.explicit_selection;
  }

  NSString* format = [req[@"imageFormat"] isKindOfClass:[NSString class]] ? req[@"imageFormat"] : @"jpeg";
  int quality = 80;
  double rawQ = 0;
  if (req[@"imageQuality"] && req[@"imageQuality"] != (id)kCFNull) {
    if (!ExtractFiniteDoubleValue(req[@"imageQuality"], &rawQ) || rawQ < 1.0 || rawQ > 100.0) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"invalid_image_quality"});
      return;
    }
    quality = static_cast<int>(std::llround(rawQ));
  }
  int maxWidth = 0;
  double rawMw = 0;
  if (req[@"imageMaxWidth"] && req[@"imageMaxWidth"] != (id)kCFNull) {
    if (!ExtractFiniteDoubleValue(req[@"imageMaxWidth"], &rawMw) || rawMw < 1.0) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"invalid_image_max_width"});
      return;
    }
    maxWidth = static_cast<int>(std::llround(rawMw));
  }

  NSDictionary* regionDict = nil;
  if (req[@"region"] && req[@"region"] != (id)kCFNull) {
    if (![req[@"region"] isKindOfClass:[NSDictionary class]]) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"invalid_region"});
      return;
    }
    regionDict = (NSDictionary*)req[@"region"];
    CGRect preRect = CGRectZero;
    NSString* preCode = nil;
    if (!ValidateAndClampScreenshotRegion(regionDict, 1e9, 1e9, &preRect, &preCode)) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : preCode ?: @"invalid_region"});
      return;
    }
  }

  if (std::chrono::steady_clock::now() >= deadline) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"deadline_exceeded", @"timedOut" : @(true)});
    return;
  }

  CGImageRef captured = nullptr;
  bool sckTimedOut = false;
  bool sckDisplayUnavailable = false;
  if (@available(macOS 14.0, *)) {
    captured = CaptureImageWithScreenCaptureKit(
        targetWindowId,
        targetDisplayId,
        explicitDisplaySelection,
        deadline,
        &sckTimedOut,
        &sckDisplayUnavailable);
  }
  if (sckTimedOut || std::chrono::steady_clock::now() >= deadline) {
    if (captured) CGImageRelease(captured);
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"deadline_exceeded", @"timedOut" : @(true)});
    return;
  }
  if (!captured && targetWindowId == 0 && explicitDisplaySelection &&
      (sckDisplayUnavailable || !ActiveDisplaysInclude(targetDisplayId))) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"display_unavailable"});
    return;
  }
  if (!captured) {
    captured = CaptureImageLegacy(targetWindowId, targetDisplayId);
  }
  if (!captured) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"screenshot_capture_failed"});
    return;
  }

  CGImageRef finalImg = captured;
  CGImageRef croppedRef = nullptr;
  if (regionDict) {
    CGRect cropRect = CGRectZero;
    NSString* regionErr = nil;
    double imgW = static_cast<double>(CGImageGetWidth(captured));
    double imgH = static_cast<double>(CGImageGetHeight(captured));
    if (!ValidateAndClampScreenshotRegion(regionDict, imgW, imgH, &cropRect, &regionErr)) {
      CGImageRelease(captured);
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : regionErr ?: @"invalid_region"});
      return;
    }
    croppedRef = CGImageCreateWithImageInRect(captured, cropRect);
    if (!croppedRef) {
      CGImageRelease(captured);
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"screenshot_crop_failed"});
      return;
    }
    finalImg = croppedRef;
  }

  NSData* encodedData = nil;
  NSString* mimeType = nil;
  int outW = 0;
  int outH = 0;
  NSString* encodeErr = nil;
  bool encodedOk = EncodeCgImageForScreenshot(
      finalImg, format, quality, maxWidth, &encodedData, &mimeType, &outW, &outH, &encodeErr);
  if (croppedRef) CGImageRelease(croppedRef);
  CGImageRelease(captured);
  if (!encodedOk || !encodedData) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : encodeErr ?: @"screenshot_encode_failed"});
    return;
  }

  NSMutableDictionary* resp = [NSMutableDictionary dictionaryWithDictionary:@{
    @"id" : reqId,
    @"ok" : @(true),
    @"mimeType" : mimeType ?: @"image/jpeg",
    @"data" : [encodedData base64EncodedStringWithOptions:0] ?: @"",
    @"width" : @(outW),
    @"height" : @(outH),
  }];
  if (resolvedApp.length > 0) resp[@"app"] = resolvedApp;
  if (resolvedBundleId.length > 0) resp[@"appId"] = resolvedBundleId;
  if (targetWindowId > 0) resp[@"windowId"] = @(targetWindowId);
  WriteJsonLine(resp);
}

#ifdef AIDESK_CU_SERVER_UNIT_TEST
extern "C" int AideskCuTestClassifyAxApiDisabled(
    bool processTrusted,
    bool procPathAvailable,
    bool* outProcPathUnavailable,
    char* outCodeBuf,
    size_t outCodeLen) {
  auto cls = ClassifyAxApiDisabledWithTrust(processTrusted, procPathAvailable);
  if (outProcPathUnavailable) *outProcPathUnavailable = cls.proc_path_unavailable;
  const char* code = cls.is_target_app_disabled ? "macos_target_app_ax_disabled" : "macos_ax_untrusted";
  if (outCodeBuf && outCodeLen > 0) {
    std::strncpy(outCodeBuf, code, outCodeLen - 1);
    outCodeBuf[outCodeLen - 1] = '\0';
  }
  return cls.is_target_app_disabled ? 1 : 0;
}

extern "C" uint32_t AideskCuTestSelectLargestWindowForPid(
    const char* candidatesJson,
    int targetPid,
    bool hasFocusedHint,
    double fx,
    double fy,
    double fw,
    double fh) {
  @autoreleasepool {
    if (!candidatesJson) return 0;
    NSData* data = [NSData dataWithBytes:candidatesJson length:std::strlen(candidatesJson)];
    id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![parsed isKindOfClass:[NSArray class]]) return 0;
    NSMutableArray* cgEntries = [NSMutableArray array];
    for (id item in (NSArray*)parsed) {
      if (![item isKindOfClass:[NSDictionary class]]) continue;
      NSDictionary* d = (NSDictionary*)item;
      CGRect rect = CGRectMake(
          [d[@"x"] doubleValue],
          [d[@"y"] doubleValue],
          [d[@"w"] doubleValue],
          [d[@"h"] doubleValue]);
      NSDictionary* boundsDict = CFBridgingRelease(CGRectCreateDictionaryRepresentation(rect));
      NSMutableDictionary* entry = [NSMutableDictionary dictionaryWithDictionary:@{
        (id)kCGWindowOwnerPID : d[@"pid"] ?: @(0),
        (id)kCGWindowLayer : d[@"layer"] ?: @(0),
        (id)kCGWindowAlpha : d[@"alpha"] ?: @(1.0),
        (id)kCGWindowNumber : d[@"windowId"] ?: @(0),
        (id)kCGWindowBounds : boundsDict ?: @{},
      }];
      if (d[@"title"]) entry[(id)kCGWindowName] = d[@"title"];
      [cgEntries addObject:entry];
    }
    auto sel = SelectLargestInteractiveWindowForPid(
        cgEntries, static_cast<pid_t>(targetPid), hasFocusedHint, CGRectMake(fx, fy, fw, fh));
    return sel.window_id;
  }
}

extern "C" int AideskCuTestValidateAndClampRegion(
    const char* regionJson,
    double imgW,
    double imgH,
    double* outX,
    double* outY,
    double* outW,
    double* outH,
    char* outCodeBuf,
    size_t outCodeLen) {
  @autoreleasepool {
    if (!regionJson) return 0;
    NSData* data = [NSData dataWithBytes:regionJson length:std::strlen(regionJson)];
    id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![parsed isKindOfClass:[NSDictionary class]]) {
      if (outCodeBuf && outCodeLen > 0) {
        std::strncpy(outCodeBuf, "invalid_region", outCodeLen - 1);
        outCodeBuf[outCodeLen - 1] = '\0';
      }
      return 0;
    }
    CGRect outRect = CGRectZero;
    NSString* code = nil;
    bool ok = ValidateAndClampScreenshotRegion(
        (NSDictionary*)parsed, imgW, imgH, &outRect, &code);
    if (!ok) {
      if (outCodeBuf && outCodeLen > 0) {
        const char* cstr = (code ?: @"invalid_region").UTF8String;
        std::strncpy(outCodeBuf, cstr, outCodeLen - 1);
        outCodeBuf[outCodeLen - 1] = '\0';
      }
      return 0;
    }
    if (outX) *outX = outRect.origin.x;
    if (outY) *outY = outRect.origin.y;
    if (outW) *outW = outRect.size.width;
    if (outH) *outH = outRect.size.height;
    return 1;
  }
}

extern "C" int AideskCuTestEncodeSyntheticImage(
    const char* format,
    int width,
    int height,
    int quality,
    int maxWidth,
    char* outMimeBuf,
    size_t outMimeLen,
    int* outW,
    int* outH,
    size_t* outBase64Len) {
  @autoreleasepool {
    if (width <= 0 || height <= 0) return 0;
    CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
    CGContextRef ctx = CGBitmapContextCreate(
        nullptr, static_cast<size_t>(width), static_cast<size_t>(height), 8, 0, cs,
        static_cast<uint32_t>(kCGImageAlphaPremultipliedLast) |
            static_cast<uint32_t>(kCGBitmapByteOrder32Big));
    if (cs) CGColorSpaceRelease(cs);
    if (!ctx) return 0;
    CGContextSetRGBFillColor(ctx, 0.2, 0.5, 0.9, 1.0);
    CGContextFillRect(ctx, CGRectMake(0, 0, width, height));
    CGImageRef img = CGBitmapContextCreateImage(ctx);
    CGContextRelease(ctx);
    if (!img) return 0;
    NSString* fmtStr = format ? [NSString stringWithUTF8String:format] : @"jpeg";
    NSData* data = nil;
    NSString* mime = nil;
    NSString* code = nil;
    int ew = 0, eh = 0;
    bool ok = EncodeCgImageForScreenshot(
        img, fmtStr, quality, maxWidth, &data, &mime, &ew, &eh, &code);
    CGImageRelease(img);
    if (!ok || !data) return 0;
    if (outMimeBuf && outMimeLen > 0) {
      std::strncpy(outMimeBuf, (mime ?: @"").UTF8String, outMimeLen - 1);
      outMimeBuf[outMimeLen - 1] = '\0';
    }
    if (outW) *outW = ew;
    if (outH) *outH = eh;
    if (outBase64Len) *outBase64Len = [data base64EncodedStringWithOptions:0].length;
    return 1;
  }
}

extern "C" int AideskCuTestSelectDisplay(
    bool hasRawDisplay,
    double rawDisplayVal,
    const uint32_t* activeDisplays,
    size_t activeCount,
    uint32_t mainDisplayId,
    bool enumOk,
    uint32_t* outDisplayId,
    bool* outExplicit,
    char* outCodeBuf,
    size_t outCodeLen) {
  @autoreleasepool {
    id rawObj = hasRawDisplay ? @(rawDisplayVal) : nil;
    std::vector<CGDirectDisplayID> list;
    if (activeDisplays && activeCount > 0) {
      list.assign(activeDisplays, activeDisplays + activeCount);
    }
    DisplaySelectionResult res = SelectDisplayFromList(rawObj, list, mainDisplayId, enumOk);
    if (outDisplayId) *outDisplayId = res.display_id;
    if (outExplicit) *outExplicit = res.explicit_selection;
    if (outCodeBuf && outCodeLen > 0) {
      const char* c = res.error_code ? res.error_code : "";
      std::strncpy(outCodeBuf, c, outCodeLen - 1);
      outCodeBuf[outCodeLen - 1] = '\0';
    }
    return res.ok ? 1 : 0;
  }
}

extern "C" uint32_t AideskCuTestMatchSckDisplay(
    const uint32_t* sckDisplays,
    size_t sckCount,
    uint32_t targetDisplayId,
    bool explicitSelection) {
  std::vector<CGDirectDisplayID> list;
  if (sckDisplays && sckCount > 0) {
    list.assign(sckDisplays, sckDisplays + sckCount);
  }
  return MatchSckDisplayId(list, targetDisplayId, explicitSelection);
}

extern "C" int AideskCuTestFormatAxDisabledDetail(
    const char* appName,
    const char* bundleId,
    int pid,
    uint32_t windowId,
    bool procPathAvailable,
    char* outDetailBuf,
    size_t outDetailLen) {
  @autoreleasepool {
    NSString* appStr = appName ? [NSString stringWithUTF8String:appName] : @"";
    NSString* bundleStr = bundleId ? [NSString stringWithUTF8String:bundleId] : @"";
    bool trusted = true;
    AxDisabledClassification cls = ClassifyAxApiDisabledWithTrust(trusted, procPathAvailable);
    NSString* label = appStr.length > 0 ? appStr : (bundleStr.length > 0 ? bundleStr : @"target app");
    NSString* winSuffix = windowId > 0 ? [NSString stringWithFormat:@", windowId=%u", windowId] : @"";
    NSString* detail = cls.proc_path_unavailable
        ? [NSString stringWithFormat:
              @"macos_target_app_ax_disabled: Accessibility permission is granted, but target app '%@' (pid=%d%@) returned kAXErrorAPIDisabled (-25211) and its running executable path is unavailable (likely auto-updated on disk while running). Restart the app, use browser_* CDP for Chrome/Edge, or use screenshot + coordinate actions.",
              label, pid, winSuffix]
        : [NSString stringWithFormat:
              @"macos_target_app_ax_disabled: Accessibility permission is granted, but target app '%@' (pid=%d%@) returned kAXErrorAPIDisabled (-25211) (likely app/tccd mismatch after on-disk update or Secure Input active). Restart the app, use browser_* CDP for Chrome/Edge, or use screenshot + coordinate actions.",
              label, pid, winSuffix];
    if (outDetailBuf && outDetailLen > 0) {
      std::strncpy(outDetailBuf, detail.UTF8String, outDetailLen - 1);
      outDetailBuf[outDetailLen - 1] = '\0';
    }
    return 1;
  }
}
#endif

int CuServerMain(int argc, char* argv[]) {
  (void)argc;
  (void)argv;
  if (!imcodes::remote_desktop::macos::IsMacosPermissionResponsibleApplication()) {
    std::cerr << "aidesk_agent_requires_signed_bundle\n";
    return EX_USAGE;
  }
  imcodes::remote_desktop::macos::PrepareMacosPermissionResponsibleApplication();

  std::cout << "{\"ready\":true}\n" << std::flush;

  std::vector<CachedSnapshot> snapshots;
  uint64_t nextGeneration = 0;
  CuStdinReader stdinReader(STDIN_FILENO);
  gActiveStdinReader = &stdinReader;
  std::string line;
  while (stdinReader.ReadLine(&line)) {
    @autoreleasepool {
      if (line.empty()) continue;
      NSData* data = [NSData dataWithBytes:line.data() length:line.size()];
      NSError* err = nil;
      id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:&err];
      if (![parsed isKindOfClass:[NSDictionary class]] || err) {
        WriteJsonLine(@{@"ok" : @(false), @"code" : @"invalid_json_request"});
        continue;
      }
      NSDictionary* req = (NSDictionary*)parsed;
      NSString* op = [req[@"op"] isKindOfClass:[NSString class]] ? req[@"op"] : @"";
      if ([op isEqualToString:@"foreground"]) {
        HandleForeground(req);
      } else if ([op isEqualToString:@"list_apps"]) {
        HandleListApps(req[@"id"]);
      } else if ([op isEqualToString:@"screenshot"]) {
        HandleScreenshot(req);
      } else if ([op isEqualToString:@"ax_tree"]) {
        HandleAxTree(req, snapshots, nextGeneration);
      } else if ([op isEqualToString:@"element_action"]) {
        HandleElementAction(req, snapshots);
      } else if ([op isEqualToString:@"click"]) {
        HandleClick(req);
      } else if ([op isEqualToString:@"type_text"]) {
        HandleTypeText(req);
      } else if ([op isEqualToString:@"press_key"]) {
        HandlePressOrHoldKey(req, false);
      } else if ([op isEqualToString:@"hold_key"]) {
        HandlePressOrHoldKey(req, true);
      } else if ([op isEqualToString:@"move"]) {
        HandleMove(req);
      } else if ([op isEqualToString:@"mouse_down"]) {
        HandleMouseButtonEdge(req, true);
      } else if ([op isEqualToString:@"mouse_up"]) {
        HandleMouseButtonEdge(req, false);
      } else if ([op isEqualToString:@"scroll"]) {
        HandleScroll(req);
      } else if ([op isEqualToString:@"drag"]) {
        HandleDrag(req);
      } else if ([op isEqualToString:@"cancel"]) {
        WriteJsonLine(@{@"id" : req[@"id"] ?: @(0), @"ok" : @(true)});
      } else if ([op isEqualToString:@"ping"]) {
        WriteJsonLine(@{@"id" : req[@"id"] ?: @(0), @"ok" : @(true)});
      } else {
        WriteJsonLine(@{@"id" : req[@"id"] ?: @(0), @"ok" : @(false), @"code" : @"unknown_op"});
      }
    }
  }
  gActiveStdinReader = nullptr;
  return EXIT_SUCCESS;
}

}  // namespace imcodes::aidesk::cu_server

#ifdef AIDESK_CU_SERVER_UNIT_TEST
extern "C" int AideskCuTestClickDispatchSequence(
    int clicks,
    int failAllocAtState,
    bool movePosts,
    bool cancelBeforeFirstPair,
    char* outCodeBuf,
    size_t outCodeLen,
    int* outMoved,
    int* outPostedPairs,
    int* outReleasedPairs);

extern "C" int AideskCuTestDeadlineAndCommitGate(
    int64_t deadlineOffsetMs,
    bool simulateCancel,
    bool dispatchedAny,
    char* outCodeBuf,
    size_t outCodeLen);

extern "C" int AideskCuTestBufferedCancel(
    const char* payload,
    size_t payloadLen,
    bool closeWriteEnd);

extern "C" float AideskCuTestComputeAxHintTimeoutSec(int64_t remMs);

extern "C" int AideskCuTestResolveWindowPointWithSnapshots(
    const char* reqJson,
    const char* preAxListJson,
    const char* postAxListJson,
    int bundlePid,
    bool hasFocusedHint,
    double fx,
    double fy,
    double fw,
    double fh,
    const char* focusedTitleUtf8,
    bool axTimedOut,
    int64_t remMs,
    double* outX,
    double* outY,
    char* outErrBuf,
    size_t outErrLen,
    int* outWindowListCalls,
    int* outAxCalls);

extern "C" int AideskCuTestResolveWindowPointWithHitTest(
    const char* reqJson,
    const char* listJson,
    int bundlePid,
    bool hitTestAvailable,
    uint32_t hitWid,
    int hitPid,
    double* outX,
    double* outY,
    char* outErrBuf,
    size_t outErrLen);

extern "C" int AideskCuTestPointHitsExpectedPid(
    const char* listJson,
    double x,
    double y,
    int expectedPid,
    bool hitTestAvailable,
    uint32_t hitWid,
    int hitPid);

extern "C" int AideskCuTestSelectTargetWindow(
    const char* candidatesJson,
    int targetPid,
    bool hasFocusedHint,
    double fx,
    double fy,
    double fw,
    double fh,
    const char* focusedTitleUtf8);

extern "C" int AideskCuTestKeyPlan(
    const char* keyJson,
    bool isHold,
    int64_t remMs,
    uint16_t* outMainCode,
    size_t* outModCount,
    char* outErrBuf,
    size_t outErrLen);

extern "C" int AideskCuTestClassifyAxApiDisabled(
    bool processTrusted,
    bool procPathAvailable,
    bool* outProcPathUnavailable,
    char* outCodeBuf,
    size_t outCodeLen);

extern "C" uint32_t AideskCuTestSelectLargestWindowForPid(
    const char* candidatesJson,
    int targetPid,
    bool hasFocusedHint,
    double fx,
    double fy,
    double fw,
    double fh);

extern "C" int AideskCuTestValidateAndClampRegion(
    const char* regionJson,
    double imgW,
    double imgH,
    double* outX,
    double* outY,
    double* outW,
    double* outH,
    char* outCodeBuf,
    size_t outCodeLen);

extern "C" int AideskCuTestEncodeSyntheticImage(
    const char* format,
    int width,
    int height,
    int quality,
    int maxWidth,
    char* outMimeBuf,
    size_t outMimeLen,
    int* outW,
    int* outH,
    size_t* outBase64Len);

extern "C" int AideskCuTestSelectDisplay(
    bool hasRawDisplay,
    double rawDisplayVal,
    const uint32_t* activeDisplays,
    size_t activeCount,
    uint32_t mainDisplayId,
    bool enumOk,
    uint32_t* outDisplayId,
    bool* outExplicit,
    char* outCodeBuf,
    size_t outCodeLen);

extern "C" uint32_t AideskCuTestMatchSckDisplay(
    const uint32_t* sckDisplays,
    size_t sckCount,
    uint32_t targetDisplayId,
    bool explicitSelection);

extern "C" int AideskCuTestFormatAxDisabledDetail(
    const char* appName,
    const char* bundleId,
    int pid,
    uint32_t windowId,
    bool procPathAvailable,
    char* outDetailBuf,
    size_t outDetailLen);
#endif
