// Compiled only by scripts/build-aidesk-app.mjs (native/macos-remote-desktop/aidesk-agent-build.json), always with -fobjc-arc: the
// remote-desktop worker build (build-worker-from-sdk.sh) excludes it.
#if !__has_feature(objc_arc)
#error "aidesk_cu_server.mm requires Objective-C ARC"
#endif

#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreFoundation/CoreFoundation.h>
#import <CoreGraphics/CoreGraphics.h>
#include <sysexits.h>
#include <sys/sysctl.h>
#include <unistd.h>

#include <algorithm>
#include <cctype>
#include <chrono>
#include <cmath>
#include <cstring>
#include <iostream>
#include <string>
#include <vector>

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

bool QueryAxFocusedWindowHint(pid_t activePid,
                              std::chrono::steady_clock::time_point deadline,
                              CGRect* outFrame,
                              NSString** outTitle,
                              bool* outTimedOut) {
  *outFrame = CGRectZero;
  if (outTitle) *outTitle = nil;
  if (outTimedOut) *outTimedOut = false;
  if (activePid <= 0 || !AXIsProcessTrusted()) return false;
  auto remHintTimeoutSec = [&]() -> float {
    auto remMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                     deadline - std::chrono::steady_clock::now())
                     .count();
    if (remMs <= 0) return 0.0f;
    return std::clamp(static_cast<float>(remMs) / 1000.0f, 0.01f, 0.05f);
  };
  float timeoutSec = remHintTimeoutSec();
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
  timeoutSec = remHintTimeoutSec();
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

id CopyAxAttr(AXUIElementRef el, CFStringRef attr) {
  CFTypeRef val = nullptr;
  if (AXUIElementCopyAttributeValue(el, attr, &val) != kAXErrorSuccess || !val) {
    return nil;
  }
  return CFBridgingRelease(val);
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
  int64_t timeoutMs = [req[@"timeoutMs"] respondsToSelector:@selector(longLongValue)]
                          ? [req[@"timeoutMs"] longLongValue]
                          : 5000;
  if (timeoutMs <= 0) timeoutMs = 5000;
  auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);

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
  ];
  CFArrayRef rawAppVals = nullptr;
  AXError appValsErr = AXUIElementCopyMultipleAttributeValues(
      appAx, (__bridge CFArrayRef)appAttrs, 0, &rawAppVals);
  if (std::chrono::steady_clock::now() >= deadline) {
    if (rawAppVals) CFRelease(rawAppVals);
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"deadline_exceeded", @"timedOut" : @(true)});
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
  id mainWindow = nil;
  id allWindowsObj = nil;
  if (!focusedWindow) {
    AXUIElementSetMessagingTimeout(appAx, remTimeoutSec());
    mainWindow = CopyAxAttr(appAx, kAXMainWindowAttribute);
    if (std::chrono::steady_clock::now() >= deadline) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"deadline_exceeded", @"timedOut" : @(true)});
      return;
    }
    AXUIElementSetMessagingTimeout(appAx, remTimeoutSec());
    allWindowsObj = CopyAxAttr(appAx, kAXWindowsAttribute);
    if (std::chrono::steady_clock::now() >= deadline) {
      WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"deadline_exceeded", @"timedOut" : @(true)});
      return;
    }
  }

  NSMutableArray* roots = [NSMutableArray array];
  if (focusedWindow) [roots addObject:focusedWindow];
  if (mainWindow && ![roots containsObject:mainWindow]) [roots addObject:mainWindow];
  if ([allWindowsObj isKindOfClass:[NSArray class]]) {
    for (id w in (NSArray*)allWindowsObj) {
      if (![roots containsObject:w]) [roots addObject:w];
    }
  }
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
  ];
  NSArray* attrsLeaf = [attrsWithChildren subarrayWithRange:NSMakeRange(0, 8)];
  CFArrayRef attrsWithChildrenRef = (__bridge CFArrayRef)attrsWithChildren;
  CFArrayRef attrsLeafRef = (__bridge CFArrayRef)attrsLeaf;

  NSMutableArray* queueEls = [NSMutableArray array];
  NSMutableArray<NSNumber*>* queueDepths = [NSMutableArray array];
  NSMutableSet* visited = [NSMutableSet set];
  for (id r in roots) {
    if (![visited containsObject:r]) {
      [visited addObject:r];
      [queueEls addObject:r];
      [queueDepths addObject:@(0)];
    }
  }

  NSMutableArray* capturedEls = [NSMutableArray array];
  NSMutableArray* skippedChildrenEls = [NSMutableArray array];
  NSMutableArray<NSString*>* nodeLines = [NSMutableArray array];
  size_t totalLineBytes = 0;
  size_t omittedCount = 0;
  NSInteger focusedIdx = -1;
  BOOL timedOut = NO;
  BOOL expandedOtherWindows = !focusedWindow;
  size_t qIdx = 0;

  while (true) {
    if (qIdx >= queueEls.count) {
      if (!expandedOtherWindows && static_cast<int>(capturedEls.count) < maxNodes) {
        expandedOtherWindows = YES;
        AXUIElementSetMessagingTimeout(appAx, remTimeoutSec());
        id extraWins = CopyAxAttr(appAx, kAXWindowsAttribute);
        if (std::chrono::steady_clock::now() >= deadline) {
          timedOut = YES;
          break;
        }
        if ([extraWins isKindOfClass:[NSArray class]]) {
          for (id w in (NSArray*)extraWins) {
            if (![visited containsObject:w]) {
              [visited addObject:w];
              [queueEls addObject:w];
              [queueDepths addObject:@(0)];
            }
          }
        }
      }
      if (qIdx >= queueEls.count) break;
    }
    if (std::chrono::steady_clock::now() >= deadline) {
      timedOut = YES;
      omittedCount += (queueEls.count - qIdx);
      break;
    }
    if (static_cast<int>(capturedEls.count) >= maxNodes) {
      omittedCount += (queueEls.count - qIdx);
      break;
    }
    id elObj = queueEls[qIdx];
    int depth = queueDepths[qIdx].intValue;
    qIdx++;

    BOOL skipChildrenFetch = (depth >= maxDepth) ||
                             (static_cast<int>(capturedEls.count) + 1 +
                              static_cast<int>(queueEls.count - qIdx)) >= maxNodes;
    AXUIElementRef el = (__bridge AXUIElementRef)elObj;
    AXUIElementSetMessagingTimeout(el, remTimeoutSec());
    CFArrayRef rawValues = nullptr;
    AXError axErr = AXUIElementCopyMultipleAttributeValues(
        el, skipChildrenFetch ? attrsLeafRef : attrsWithChildrenRef, 0, &rawValues);
    if (std::chrono::steady_clock::now() >= deadline) {
      if (rawValues) CFRelease(rawValues);
      timedOut = YES;
      break;
    }
    if (axErr != kAXErrorSuccess || !rawValues) {
      if (axErr == kAXErrorAPIDisabled) {
        WriteJsonLine(@{
          @"id" : reqId,
          @"ok" : @(false),
          @"code" : @"macos_ax_untrusted",
        });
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

    if (focusedEl && focusedIdx < 0 && CFEqual((__bridge CFTypeRef)elObj, (__bridge CFTypeRef)focusedEl)) {
      focusedIdx = static_cast<NSInteger>(capturedEls.count);
    }

    NSString* roleStr = ShortAxRole([roleVal isKindOfClass:[NSString class]] ? roleVal : nil);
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
    if (ExtractAxFrame(posVal, sizeVal, &frame)) {
      [line appendFormat:@" (%.0f,%.0f %.0fx%.0f)", frame.origin.x, frame.origin.y,
                         frame.size.width, frame.size.height];
    }

    size_t lineBytes = [line lengthOfBytesUsingEncoding:NSUTF8StringEncoding] + 1;
    if (totalLineBytes + lineBytes + 256 > kMaxTextBytes) {
      omittedCount += 1 + (queueEls.count - qIdx);
      break;
    }

    [capturedEls addObject:elObj];
    [nodeLines addObject:line];
    totalLineBytes += lineBytes;
    if (skipChildrenFetch) {
      [skippedChildrenEls addObject:elObj];
    }

    if (!skipChildrenFetch && [childrenVal isKindOfClass:[NSArray class]]) {
      NSArray* children = (NSArray*)childrenVal;
      if (depth >= maxDepth) {
        omittedCount += children.count;
      } else {
        for (id child in children) {
          if (![visited containsObject:child]) {
            [visited addObject:child];
            [queueEls addObject:child];
            [queueDepths addObject:@(depth + 1)];
          }
        }
      }
    }
  }

  if (!timedOut && omittedCount == 0 && skippedChildrenEls.count > 0) {
    for (id skippedObj in skippedChildrenEls) {
      if (std::chrono::steady_clock::now() >= deadline) {
        timedOut = YES;
        break;
      }
      AXUIElementRef sel = (__bridge AXUIElementRef)skippedObj;
      AXUIElementSetMessagingTimeout(sel, remTimeoutSec());
      CFIndex childCount = 0;
      AXError cntErr = AXUIElementGetAttributeValueCount(sel, kAXChildrenAttribute, &childCount);
      if (std::chrono::steady_clock::now() >= deadline) {
        timedOut = YES;
        break;
      }
      if (cntErr == kAXErrorSuccess && childCount > 0) {
        omittedCount += static_cast<size_t>(childCount);
        break;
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

  id liveRole = CopyAxAttr(el, kAXRoleAttribute);
  if (std::chrono::steady_clock::now() >= deadline) {
    WriteJsonLine(@{@"id" : reqId, @"ok" : @(false), @"code" : @"deadline_exceeded", @"timedOut" : @(true)});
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

}  // namespace

bool IsCuServerInvocation(int argc, char* argv[]) {
  return argc == 2 && argv != nullptr && argv[1] != nullptr &&
         std::strcmp(argv[1], kCuServerFlag) == 0;
}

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
  std::string line;
  while (std::getline(std::cin, line)) {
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
      } else if ([op isEqualToString:@"ax_tree"]) {
        HandleAxTree(req, snapshots, nextGeneration);
      } else if ([op isEqualToString:@"element_action"]) {
        HandleElementAction(req, snapshots);
      } else if ([op isEqualToString:@"ping"]) {
        WriteJsonLine(@{@"id" : req[@"id"] ?: @(0), @"ok" : @(true)});
      } else {
        WriteJsonLine(@{@"id" : req[@"id"] ?: @(0), @"ok" : @(false), @"code" : @"unknown_op"});
      }
    }
  }
  return EXIT_SUCCESS;
}

}  // namespace imcodes::aidesk::cu_server
