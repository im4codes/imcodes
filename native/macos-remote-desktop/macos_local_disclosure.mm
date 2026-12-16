#include "macos_local_disclosure.h"
#include "../remote-desktop-common/aidesk_product_name.h"
#include "../remote-desktop-common/local_indicator_i18n.h"
#include "../remote-desktop-common/local_indicator_visuals.h"
#include "../posix-shared/local_management_open_window_posix.h"

#import <AppKit/AppKit.h>

#include <sysexits.h>
#import <Foundation/Foundation.h>

#include <dispatch/dispatch.h>

#include <cmath>
#include <chrono>
#include <cstdlib>
#include <functional>
#include <mutex>
#include <utility>

using IMCodesDisclosureEventSink =
    imcodes::remote_desktop::macos::MacosDisclosureEventSink;


// Port of the Windows host's LocalIndicator (local_indicator.cc): the same
// corner placement, geometry, palette, brand mark, fold control and Stop
// affordance, so an operator sees one product on both platforms. Geometry is
// in points on a flipped (top-left origin) view so the rectangles read exactly
// like the Windows client-area math.
static const CGFloat kIMCodesIndicatorExpandedWidth = 368.0;
static const CGFloat kIMCodesIndicatorExpandedHeight = 148.0;
static const CGFloat kIMCodesIndicatorCollapsedWidth =
    imcodes::remote_desktop::common::kLocalIndicatorIdleWidth;
static const CGFloat kIMCodesIndicatorCollapsedHeight =
    imcodes::remote_desktop::common::kLocalIndicatorCollapsedHeight;
static const CGFloat kIMCodesIndicatorCornerMargin = 14.0;
static const CGFloat kIMCodesIndicatorLogoSize = 20.0;

static std::int64_t IMCodesMonotonicNowMs() noexcept {
  return static_cast<std::int64_t>(
      std::chrono::duration_cast<std::chrono::milliseconds>(
          std::chrono::steady_clock::now().time_since_epoch())
          .count());
}
static NSString *const kIMCodesIndicatorCollapsedKey =
    @"RemoteDesktopIndicatorCollapsed";
static NSString *const kIMCodesIndicatorPlacementKey =
    @"RemoteDesktopIndicatorPlacement";
// The canonical brand mark (web/public/imcodes-brand-logo.png), shipped in
// aiDesk.app's Resources by scripts/build-aidesk-app.mjs.
static NSString *const kIMCodesIndicatorLogoResource = @"imcodes-brand-logo.png";

static NSColor *IMCodesRgb(int r, int g, int b) {
  return [NSColor colorWithSRGBRed:r / 255.0 green:g / 255.0 blue:b / 255.0
                             alpha:1.0];
}

static NSImage *IMCodesIndicatorLogo() {
  static NSImage *logo = nil;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    // Helpers/<this executable> -> Contents/Resources/<logo>.
    NSString *executable = [[NSBundle mainBundle] executablePath];
    NSString *contents = [[executable stringByDeletingLastPathComponent]
        stringByDeletingLastPathComponent];
    NSString *path = [[contents stringByAppendingPathComponent:@"Resources"]
        stringByAppendingPathComponent:kIMCodesIndicatorLogoResource];
    logo = [[NSImage alloc] initWithContentsOfFile:path];
  });
  return logo;
}

static imcodes::remote_desktop::common::LocalIndicatorLocale
IMCodesDetectMacosIndicatorLocale() {
  const char *overrideLang = std::getenv("IMCODES_UI_LANG");
  if (overrideLang != nullptr && *overrideLang != '\0') {
    return imcodes::remote_desktop::common::ParseLocalIndicatorLocale(
        overrideLang);
  }
  NSArray<NSString *> *preferred = [NSLocale preferredLanguages];
  NSString *primary = preferred.firstObject;
  if (primary != nil && primary.UTF8String != nullptr) {
    return imcodes::remote_desktop::common::ParseLocalIndicatorLocale(
        primary.UTF8String);
  }
  return imcodes::remote_desktop::common::LocalIndicatorLocale::kEn;
}

@class IMCodesLocalDisclosureController;

@interface IMCodesIndicatorView : NSView {
@private
  imcodes::remote_desktop::common::LocalIndicatorGestureTracker _gesture;
}
@property(nonatomic) BOOL collapsed;
@property(nonatomic) BOOL tucked;
@property(nonatomic) imcodes::remote_desktop::common::LocalIndicatorEdge edge;
@property(nonatomic) BOOL confirmingStop;
@property(nonatomic) BOOL stopping;
@property(nonatomic) BOOL accessPaused;
@property(nonatomic) std::uint32_t viewers;
@property(nonatomic) std::uint32_t controllers;
@property(nonatomic) std::int64_t burstStartMs;
@property(nonatomic) std::int64_t lastActivityMs;
@property(nonatomic) int activityFrame;
@property(nonatomic, weak) IMCodesLocalDisclosureController *owner;
- (NSRect)tuckRect;
- (NSRect)collapseRect;
- (NSRect)stopRect;
- (void)cancelActiveGesture;
@end

@interface IMCodesLocalDisclosureController : NSObject <NSWindowDelegate> {
@private
  IMCodesDisclosureEventSink _eventSink;
  std::uint64_t _generation;
  BOOL _suppressCloseEvent;
  BOOL _observingScreenChanges;
  BOOL _hasPositionedWindow;
  NSUserDefaults *_defaults;
  NSWindow *_window;
  NSTextField *_viewerLabel;
  NSTextField *_controllerLabel;
  IMCodesIndicatorView *_indicatorView;
  NSUInteger _autoCollapseGeneration;
  NSTimer *_activityTimer;
  CGFloat _presentedCollapsedWidth;
  imcodes::remote_desktop::common::LocalIndicatorAnchorState _anchor;
}

@property(nonatomic, strong) NSWindow *window;
@property(nonatomic, strong) NSTextField *viewerLabel;
@property(nonatomic, strong) NSTextField *controllerLabel;
@property(nonatomic, strong) IMCodesIndicatorView *indicatorView;

- (void)setEventSink:(IMCodesDisclosureEventSink)sink
          generation:(std::uint64_t)generation;
- (void)stopPressed:(id)sender;
- (void)openManagement;
- (void)applyCollapsed:(BOOL)collapsed persist:(BOOL)persist;
- (void)applyTucked:(BOOL)tucked;
- (void)restorePlacementState;
- (void)persistPlacementState;
- (NSRect)recordDragFrame:(NSRect)windowFrame screenPoint:(NSPoint)screenPoint;
- (void)anchorToCorner;
- (void)ensureScreenParametersObserver;
- (void)removeScreenParametersObserver;
- (void)screenParametersDidChange:(NSNotification *)notification;
- (void)hideWithoutEvent;
- (void)refreshLocalizedDisclosureStrings;
- (void)scheduleAutoCollapse;
- (void)recordInputActivity;

@end

static NSPoint IMCodesEventScreenPoint(NSWindow *fallbackWindow,
                                       NSEvent *event) {
  if (event != nil && event.window != nil) {
    return [event.window convertPointToScreen:event.locationInWindow];
  }
  if (fallbackWindow != nil && event != nil) {
    return [fallbackWindow convertPointToScreen:event.locationInWindow];
  }
  return [NSEvent mouseLocation];
}

static NSScreen *IMCodesScreenForPoint(NSPoint point) {
  for (NSScreen *candidate in [NSScreen screens]) {
    if (NSPointInRect(point, candidate.frame)) {
      return candidate;
    }
  }
  return [NSScreen mainScreen] ?: [[NSScreen screens] firstObject];
}

static imcodes::remote_desktop::common::LocalIndicatorRect
IMCodesTopDownWorkRect(NSRect visible) {
  return {
      static_cast<int>(std::lround(NSMinX(visible))),
      static_cast<int>(std::lround(-NSMaxY(visible))),
      std::max(1, static_cast<int>(std::lround(NSWidth(visible)))),
      std::max(1, static_cast<int>(std::lround(NSHeight(visible)))),
  };
}

static imcodes::remote_desktop::common::LocalIndicatorRect
IMCodesTopDownFromAppKit(NSRect frame) {
  return {
      static_cast<int>(std::lround(NSMinX(frame))),
      static_cast<int>(std::lround(-NSMaxY(frame))),
      std::max(1, static_cast<int>(std::lround(NSWidth(frame)))),
      std::max(1, static_cast<int>(std::lround(NSHeight(frame)))),
  };
}

static NSRect IMCodesAppKitFromTopDown(
    const imcodes::remote_desktop::common::LocalIndicatorRect &rect) {
  return NSMakeRect(
      static_cast<CGFloat>(rect.x),
      -static_cast<CGFloat>(static_cast<std::int64_t>(rect.y) + rect.height),
      static_cast<CGFloat>(rect.width), static_cast<CGFloat>(rect.height));
}

static imcodes::remote_desktop::macos::MacosScreenBounds
IMCodesScreenBoundsFromScreen(NSScreen *screen) {
  if (screen == nil) {
    return {{0, 0, 1280, 800}, {0, 0, 1280, 800}};
  }
  auto toRect = [](NSRect r) {
    return imcodes::remote_desktop::common::LocalIndicatorRect{
        static_cast<int>(std::lround(NSMinX(r))),
        static_cast<int>(std::lround(NSMinY(r))),
        std::max(1, static_cast<int>(std::lround(NSWidth(r)))),
        std::max(1, static_cast<int>(std::lround(NSHeight(r)))),
    };
  };
  return {toRect(screen.frame), toRect(screen.visibleFrame)};
}

static std::vector<imcodes::remote_desktop::macos::MacosScreenBounds>
IMCodesAllScreenBounds() {
  std::vector<imcodes::remote_desktop::macos::MacosScreenBounds> result;
  for (NSScreen *candidate in [NSScreen screens]) {
    result.push_back(IMCodesScreenBoundsFromScreen(candidate));
  }
  return result;
}

@implementation IMCodesLocalDisclosureController

@synthesize window = _window;
@synthesize viewerLabel = _viewerLabel;
@synthesize controllerLabel = _controllerLabel;
@synthesize indicatorView = _indicatorView;

- (void)setEventSink:(IMCodesDisclosureEventSink)sink
          generation:(std::uint64_t)generation {
  _eventSink = std::move(sink);
  _generation = generation;
}

- (void)stopPressed:(id)sender {
  (void)sender;
  [_window orderOut:nil];
  IMCodesDisclosureEventSink sink = _eventSink;
  if (sink) {
    sink(imcodes::remote_desktop::macos::MacosDisclosureEvent::kLocalStop,
         _generation);
  }
}

- (void)openManagement {
  // The node decides how the panel opens; ask it off the main thread and open the URL only when it cannot.
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    if (imcodes::remote_desktop::common::RequestLocalManagementWindow()) return;
    dispatch_async(dispatch_get_main_queue(), ^{
      NSURL *url = [NSURL URLWithString:@(imcodes::remote_desktop::common::kLocalManagementUrl)];
      if (url != nil) [[NSWorkspace sharedWorkspace] openURL:url];
    });
  });
}


- (NSUserDefaults *)placementDefaults {
  if (_defaults != nil) return _defaults;
  const char *suite = std::getenv("IMCODES_DISCLOSURE_DEFAULTS_SUITE");
  if (suite != nullptr && suite[0] != '\0') {
    NSString *suiteName = [NSString stringWithUTF8String:suite];
    if (suiteName.length > 0) {
      _defaults = [[NSUserDefaults alloc] initWithSuiteName:suiteName];
    }
  }
  if (_defaults == nil) {
    _defaults = [NSUserDefaults standardUserDefaults];
  }
  return _defaults;
}

- (NSString *)placementDefaultsKey {
  const char *prefix = std::getenv("IMCODES_DISCLOSURE_STATE_KEY_PREFIX");
  if (prefix != nullptr && prefix[0] != '\0') {
    NSString *prefixStr = [NSString stringWithUTF8String:prefix];
    if (prefixStr.length > 0) {
      return [prefixStr stringByAppendingString:kIMCodesIndicatorPlacementKey];
    }
  }
  return kIMCodesIndicatorPlacementKey;
}

- (void)restorePlacementState {
  NSUserDefaults *defaults = [self placementDefaults];
  NSString *raw = [defaults stringForKey:[self placementDefaultsKey]];
  imcodes::remote_desktop::common::LocalIndicatorPersistedState persisted{};
  if (raw != nil) {
    const char *utf8 = [raw UTF8String];
    if (utf8 != nullptr) {
      imcodes::remote_desktop::common::LocalIndicatorParseState(utf8,
                                                                &persisted);
    }
  }
  // Always launch compact: never restore legacy persisted expanded state.
  _indicatorView.collapsed = YES;
  _indicatorView.tucked = persisted.tucked ? YES : NO;
  if (persisted.has_custom_position) {
    _anchor.has_custom_position = true;
    _anchor.edge = persisted.edge;
    _anchor.anchor_x = persisted.anchor_x;
    _anchor.anchor_y = persisted.anchor_y;
    _anchor.anchor_width = std::max(1, persisted.anchor_width);
    _anchor.anchor_height = std::max(1, persisted.anchor_height);
  } else {
    _anchor = imcodes::remote_desktop::common::LocalIndicatorAnchorState{};
    _anchor.edge = persisted.edge;
  }
  _indicatorView.edge = _anchor.edge;
}

- (void)persistPlacementState {
  const auto state =
      imcodes::remote_desktop::common::LocalIndicatorPersistedStateFromAnchor(
          _anchor, _indicatorView.tucked == YES);
  const std::string serialized =
      imcodes::remote_desktop::common::LocalIndicatorSerializeState(state);
  NSString *encoded = [NSString stringWithUTF8String:serialized.c_str()];
  if (encoded == nil) return;
  [[self placementDefaults] setObject:encoded
                               forKey:[self placementDefaultsKey]];
}

- (void)applyCollapsed:(BOOL)collapsed persist:(BOOL)persist {
  if (persist) {
    [[self placementDefaults] setBool:collapsed
                               forKey:kIMCodesIndicatorCollapsedKey];
  }
  const BOOL wasTucked = _indicatorView.tucked;
  _indicatorView.collapsed = collapsed;
  if (!collapsed) {
    _indicatorView.tucked = NO;
  }
  if (wasTucked && !_indicatorView.tucked) {
    [self persistPlacementState];
  }
  [self anchorToCorner];
  [_indicatorView setNeedsDisplay:YES];
  [_window invalidateCursorRectsForView:_indicatorView];
}

- (void)applyTucked:(BOOL)tucked {
  _indicatorView.tucked = tucked;
  if (tucked) {
    _indicatorView.collapsed = YES;
    _indicatorView.confirmingStop = NO;
    ++_autoCollapseGeneration;
  }
  [self persistPlacementState];
  [self anchorToCorner];
  [_indicatorView setNeedsDisplay:YES];
  [_window invalidateCursorRectsForView:_indicatorView];
}

- (NSRect)recordDragFrame:(NSRect)windowFrame screenPoint:(NSPoint)screenPoint {
  NSScreen *screen = IMCodesScreenForPoint(screenPoint);
  const NSRect visible =
      screen != nil ? screen.visibleFrame : NSMakeRect(0, 0, 1280, 800);
  const auto work = IMCodesTopDownWorkRect(visible);
  const auto prevEdge = _anchor.edge;
  imcodes::remote_desktop::common::LocalIndicatorRecordDragAnchor(
      _anchor, work, IMCodesTopDownFromAppKit(windowFrame));
  _indicatorView.edge = _anchor.edge;
  if (_anchor.edge != prevEdge) {
    [_indicatorView setNeedsDisplay:YES];
  }
  return IMCodesAppKitFromTopDown(
      {_anchor.anchor_x, _anchor.anchor_y, _anchor.anchor_width,
       _anchor.anchor_height});
}

- (CGFloat)desiredCollapsedWidth {
  if (_indicatorView == nil) return kIMCodesIndicatorCollapsedWidth;
  const imcodes::remote_desktop::common::LocalIndicatorActivityState state{
      _indicatorView.burstStartMs, _indicatorView.lastActivityMs};
  const BOOL active = state.IsActive(IMCodesMonotonicNowMs());
  return static_cast<CGFloat>(
      imcodes::remote_desktop::common::LocalIndicatorCollapsedWidth(
          _indicatorView.viewers, _indicatorView.controllers, active));
}

- (void)anchorToCorner {
  if (_window == nil) {
    return;
  }
  const BOOL collapsed = _indicatorView.collapsed;
  const BOOL tucked = _indicatorView.tucked;
  const auto mode = imcodes::remote_desktop::common::LocalIndicatorResolveDisplayMode(
      collapsed == YES, tucked == YES);
  const CGFloat collapsedWidth = [self desiredCollapsedWidth];
  int width = 0;
  int height = 0;
  if (mode == imcodes::remote_desktop::common::LocalIndicatorDisplayMode::kTucked) {
    const auto tuckedSize =
        imcodes::remote_desktop::common::LocalIndicatorTuckedSize(_anchor.edge);
    width = tuckedSize.width;
    height = tuckedSize.height;
  } else if (mode ==
             imcodes::remote_desktop::common::LocalIndicatorDisplayMode::kCompact) {
    width = static_cast<int>(std::lround(collapsedWidth));
    height = static_cast<int>(std::lround(kIMCodesIndicatorCollapsedHeight));
    _presentedCollapsedWidth = collapsedWidth;
  } else {
    width = static_cast<int>(std::lround(kIMCodesIndicatorExpandedWidth));
    height = static_cast<int>(std::lround(kIMCodesIndicatorExpandedHeight));
  }
  std::vector<imcodes::remote_desktop::macos::MacosScreenBounds> screens;
  NSScreen *windowScreen = _window.screen;
  if (_anchor.has_custom_position && _hasPositionedWindow &&
      windowScreen != nil && [[NSScreen screens] containsObject:windowScreen]) {
    screens.push_back(IMCodesScreenBoundsFromScreen(windowScreen));
  } else if (_anchor.has_custom_position) {
    screens = IMCodesAllScreenBounds();
    if (screens.empty()) {
      screens.push_back(IMCodesScreenBoundsFromScreen(
          IMCodesScreenForPoint([NSEvent mouseLocation])));
    }
  } else {
    screens.push_back(IMCodesScreenBoundsFromScreen(
        IMCodesScreenForPoint([NSEvent mouseLocation])));
  }
  const auto target =
      imcodes::remote_desktop::macos::RestoreMacosAnchorFrameOnScreens(
          screens, &_anchor, width, height, mode,
          static_cast<int>(std::lround(kIMCodesIndicatorCornerMargin)));
  _indicatorView.edge = _anchor.edge;
  [_window setFrame:NSMakeRect(static_cast<CGFloat>(target.x),
                               static_cast<CGFloat>(target.y),
                               static_cast<CGFloat>(target.width),
                               static_cast<CGFloat>(target.height))
            display:YES];
  _hasPositionedWindow = YES;
}

- (void)ensureScreenParametersObserver {
  if (_observingScreenChanges) return;
  [[NSNotificationCenter defaultCenter]
      addObserver:self
         selector:@selector(screenParametersDidChange:)
             name:NSApplicationDidChangeScreenParametersNotification
           object:nil];
  _observingScreenChanges = YES;
}

- (void)removeScreenParametersObserver {
  if (!_observingScreenChanges) return;
  [[NSNotificationCenter defaultCenter]
      removeObserver:self
                name:NSApplicationDidChangeScreenParametersNotification
              object:nil];
  _observingScreenChanges = NO;
}

- (void)screenParametersDidChange:(NSNotification *)notification {
  (void)notification;
  if (_window == nil || _indicatorView == nil) return;
  [self anchorToCorner];
  [_indicatorView setNeedsDisplay:YES];
}

- (void)dealloc {
  [self removeScreenParametersObserver];
}

- (void)scheduleAutoCollapse {
  if (_indicatorView == nil || _indicatorView.viewers == 0) return;
  const NSUInteger generation = ++_autoCollapseGeneration;
  dispatch_after(dispatch_time(
      DISPATCH_TIME_NOW,
      imcodes::remote_desktop::common::kLocalIndicatorAutoCollapseDelayMs *
          NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
    if (generation == self->_autoCollapseGeneration &&
        !self.indicatorView.tucked &&
        !self.indicatorView.collapsed &&
        !self.indicatorView.confirmingStop &&
        self.indicatorView.viewers > 0) {
      [self applyCollapsed:YES persist:NO];
    }
  });
}

- (void)windowDidResignKey:(NSNotification *)notification {
  (void)notification;
  [_indicatorView cancelActiveGesture];
}

- (void)windowWillClose:(NSNotification *)notification {
  (void)notification;
  [_indicatorView cancelActiveGesture];
  if (_suppressCloseEvent) {
    return;
  }
  IMCodesDisclosureEventSink sink = _eventSink;
  if (sink) {
    sink(imcodes::remote_desktop::macos::MacosDisclosureEvent::kWindowClosed,
         _generation);
  }
}

- (void)recordInputActivity {
  if (_indicatorView == nil) return;
  const std::int64_t now = IMCodesMonotonicNowMs();
  imcodes::remote_desktop::common::LocalIndicatorActivityState state{
      _indicatorView.burstStartMs, _indicatorView.lastActivityMs};
  state.RecordEvent(now);
  _indicatorView.burstStartMs = state.burst_start_ms;
  _indicatorView.lastActivityMs = state.last_activity_ms;
  _indicatorView.activityFrame = state.Frame(now);
  if (_indicatorView.collapsed && !_indicatorView.tucked &&
      [self desiredCollapsedWidth] != _presentedCollapsedWidth) {
    [self anchorToCorner];
  }
  if (_activityTimer == nil) {
    _activityTimer = [NSTimer
        scheduledTimerWithTimeInterval:
            imcodes::remote_desktop::common::kLocalIndicatorActivityTickMs /
            1000.0
                                target:self
                              selector:@selector(onActivityTimer:)
                              userInfo:nil
                               repeats:YES];
  }
  [_indicatorView setNeedsDisplay:YES];
}

- (void)onActivityTimer:(NSTimer *)timer {
  (void)timer;
  if (_indicatorView == nil) {
    [_activityTimer invalidate];
    _activityTimer = nil;
    return;
  }
  const std::int64_t now = IMCodesMonotonicNowMs();
  const imcodes::remote_desktop::common::LocalIndicatorActivityState state{
      _indicatorView.burstStartMs, _indicatorView.lastActivityMs};
  const BOOL active = state.IsActive(now);
  _indicatorView.activityFrame = state.Frame(now);
  if (!active) {
    [_activityTimer invalidate];
    _activityTimer = nil;
    if (_indicatorView.collapsed && !_indicatorView.tucked &&
        [self desiredCollapsedWidth] != _presentedCollapsedWidth) {
      [self anchorToCorner];
    }
  }
  [_indicatorView setNeedsDisplay:YES];
}

- (void)refreshLocalizedDisclosureStrings {
  const auto locale = IMCodesDetectMacosIndicatorLocale();
  const BOOL paused = _indicatorView != nil && _indicatorView.accessPaused;
  const std::uint32_t viewers =
      _indicatorView != nil ? _indicatorView.viewers : 0;
  const std::uint32_t controllers =
      _indicatorView != nil ? _indicatorView.controllers : 0;
  if (_indicatorView != nil) {
    const std::string tip =
        imcodes::remote_desktop::common::FormatLocalIndicatorTooltip(
            locale, paused != NO, viewers, controllers);
    const std::string a11y =
        imcodes::remote_desktop::common::FormatLocalIndicatorAccessibilityLabel(
            locale, paused != NO, viewers, controllers);
    _indicatorView.toolTip = [NSString stringWithUTF8String:tip.c_str()];
    _indicatorView.accessibilityLabel =
        [NSString stringWithUTF8String:a11y.c_str()];
  }
  if (_viewerLabel != nil) {
    const std::string viewerText =
        imcodes::remote_desktop::common::FormatLocalIndicatorViewerCountLabel(
            locale, viewers);
    _viewerLabel.stringValue =
        [NSString stringWithUTF8String:viewerText.c_str()];
  }
  if (_controllerLabel != nil) {
    const std::string controllerText = imcodes::remote_desktop::common::
        FormatLocalIndicatorControllerCountLabel(locale, controllers);
    _controllerLabel.stringValue =
        [NSString stringWithUTF8String:controllerText.c_str()];
  }
}

- (void)hideWithoutEvent {
  [self removeScreenParametersObserver];
  [_indicatorView cancelActiveGesture];
  [_activityTimer invalidate];
  _activityTimer = nil;
  _suppressCloseEvent = YES;
  [_window orderOut:nil];
  [_window close];
  _window = nil;
  _viewerLabel = nil;
  _controllerLabel = nil;
  _indicatorView = nil;
  _eventSink = {};
  _generation = 0;
  _suppressCloseEvent = NO;
}

@end

@implementation IMCodesIndicatorView

- (BOOL)isFlipped {
  return YES;
}

- (BOOL)acceptsFirstMouse:(NSEvent *)event {
  (void)event;
  // A non-activating panel never becomes key; without this the first click on
  // the collapsed badge was swallowed and the indicator could not be reopened.
  return YES;
}

- (NSRect)tuckRect {
  const NSRect b = self.bounds;
  return NSMakeRect(NSMaxX(b) - 80.0, 8.0, 34.0, 32.0);
}

- (NSRect)collapseRect {
  const NSRect b = self.bounds;
  return NSMakeRect(NSMaxX(b) - 42.0, 8.0, 34.0, 32.0);
}

- (NSRect)stopRect {
  const NSRect b = self.bounds;
  return NSMakeRect(16.0, NSMaxY(b) - 50.0, NSWidth(b) - 32.0, 36.0);
}

- (void)fillRounded:(NSRect)rect radius:(CGFloat)radius fill:(NSColor *)fill
             border:(NSColor *)border {
  NSBezierPath *path =
      [NSBezierPath bezierPathWithRoundedRect:NSInsetRect(rect, 0.5, 0.5)
                                      xRadius:radius / 2.0
                                      yRadius:radius / 2.0];
  [fill setFill];
  [path fill];
  [border setStroke];
  path.lineWidth = 1.0;
  [path stroke];
}

- (BOOL)drawLogoInRect:(NSRect)rect {
  NSImage *logo = IMCodesIndicatorLogo();
  if (logo == nil) {
    return NO;
  }
  [logo drawInRect:rect
          fromRect:NSZeroRect
         operation:NSCompositingOperationSourceOver
          fraction:1.0
    respectFlipped:YES
             hints:@{NSImageHintInterpolation : @(NSImageInterpolationHigh)}];
  return YES;
}

static void IMCodesDrawTinyRobot(NSRect box, int frame, BOOL active,
                                 NSColor *border, NSColor *surface) {
  static constexpr CGFloat kAntennaDy[4] = {0.0, -2.0, -1.0, 0.0};
  static constexpr CGFloat kEyeDx[4] = {0.0, 1.0, 0.0, -1.0};
  static constexpr CGFloat kRightArmDy[4] = {0.0, -2.0, -4.0, -2.0};
  static constexpr CGFloat kLeftArmDy[4] = {0.0, -1.0, 0.0, -2.0};
  const int f = active ? (frame & 3) : 0;
  const CGFloat antDy = active ? kAntennaDy[f] : 0.0;
  const CGFloat eyeDx = active ? kEyeDx[f] : 0.0;
  const CGFloat rarmDy = active ? kRightArmDy[f] : 0.0;
  const CGFloat larmDy = active ? kLeftArmDy[f] : 0.0;

  NSColor *accent = (active && (f % 2 == 1))
      ? [NSColor colorWithSRGBRed:227.0 / 255.0
                            green:247.0 / 255.0
                             blue:255.0 / 255.0
                            alpha:1.0]
      : border;

  const CGFloat x = NSMinX(box);
  const CGFloat y = NSMinY(box);

  // Antenna stem + orb.
  [border setFill];
  NSRectFill(NSMakeRect(x + 10.0, y + 3.0 + antDy, 2.0, 3.0));
  [accent setFill];
  [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(x + 9.0, y + 0.5 + antDy,
                                                     4.0, 4.0)] fill];

  // Articulated left/right wave arms.
  [border setFill];
  [[NSBezierPath bezierPathWithRoundedRect:NSMakeRect(x + 1.0, y + 10.0 + larmDy,
                                                      2.5, 5.0)
                                   xRadius:1.0
                                   yRadius:1.0] fill];
  [accent setFill];
  [[NSBezierPath bezierPathWithRoundedRect:NSMakeRect(x + 18.5, y + 10.0 + rarmDy,
                                                      2.5, 5.0)
                                   xRadius:1.0
                                   yRadius:1.0] fill];

  // Rounded robot head.
  NSBezierPath *head = [NSBezierPath
      bezierPathWithRoundedRect:NSMakeRect(x + 4.0, y + 6.0, 14.0, 12.0)
                        xRadius:3.0
                        yRadius:3.0];
  [surface setFill];
  [head fill];
  [border setStroke];
  head.lineWidth = 1.25;
  [head stroke];

  // Scanning/blinking visor eyes.
  const CGFloat eyeH = (active && f == 2) ? 1.5 : 3.0;
  const CGFloat eyeY = y + 10.0 + (active && f == 2 ? 0.75 : 0.0);
  [accent setFill];
  [[NSBezierPath bezierPathWithRoundedRect:NSMakeRect(x + 7.0 + eyeDx, eyeY,
                                                      2.5, eyeH)
                                   xRadius:0.8
                                   yRadius:0.8] fill];
  [[NSBezierPath bezierPathWithRoundedRect:NSMakeRect(x + 12.5 + eyeDx, eyeY,
                                                      2.5, eyeH)
                                   xRadius:0.8
                                   yRadius:0.8] fill];

  // Subtle status chin line.
  [border setFill];
  NSRectFill(NSMakeRect(x + 8.0, y + 15.0, 6.0, 1.0));
}

- (void)drawRect:(NSRect)dirty {
  (void)dirty;
  const NSRect client = self.bounds;
  NSColor *surface = IMCodesRgb(5, 16, 29);
  NSColor *border = self.accessPaused ? IMCodesRgb(129, 139, 151)
      : self.controllers > 0 ? IMCodesRgb(244, 80, 112)
      : self.viewers > 0 ? IMCodesRgb(242, 169, 59)
                         : IMCodesRgb(50, 196, 255);
  [[NSColor clearColor] setFill];
  NSRectFill(client);
  [self fillRounded:client
             radius:(self.tucked ? 5.0 : (self.collapsed ? 12.0 : 18.0)) * 2.0
               fill:surface
             border:border];

  if (self.tucked) {
    const char chevron =
        imcodes::remote_desktop::common::LocalIndicatorExpandChevron(self.edge);
    NSString *arrow = [NSString stringWithFormat:@"%c", chevron];
    NSMutableParagraphStyle *centered = [[NSMutableParagraphStyle alloc] init];
    centered.alignment = NSTextAlignmentCenter;
    NSDictionary *attrs = @{
      NSFontAttributeName : [NSFont boldSystemFontOfSize:10.0],
      NSForegroundColorAttributeName : border,
      NSParagraphStyleAttributeName : centered,
    };
    const CGFloat h = [arrow sizeWithAttributes:attrs].height;
    [arrow drawInRect:NSMakeRect(0.0, NSMidY(client) - h / 2.0,
                                 NSWidth(client), h)
        withAttributes:attrs];
    return;
  }

  if (self.collapsed) {
    // Disjoint x-ranges separate the chevron, tiny robot, and badge.
    const char chevron =
        imcodes::remote_desktop::common::LocalIndicatorExpandChevron(self.edge);
    NSString *arrow = [NSString stringWithFormat:@"%c", chevron];
    [arrow drawInRect:NSMakeRect(4.0, 7.0, 18.0, 24.0)
        withAttributes:@{
          NSFontAttributeName : [NSFont boldSystemFontOfSize:18.0],
          NSForegroundColorAttributeName : border,
        }];
    const std::int64_t now = IMCodesMonotonicNowMs();
    const imcodes::remote_desktop::common::LocalIndicatorActivityState activityState{
        self.burstStartMs, self.lastActivityMs};
    const BOOL activityActive = activityState.IsActive(now);
    const int frame = activityState.Frame(now);
    const std::string badge =
        imcodes::remote_desktop::common::LocalIndicatorBadgeText(self.viewers);
    if (self.viewers > 0 || self.controllers > 0 || activityActive) {
      IMCodesDrawTinyRobot(NSMakeRect(22.0, 8.0, 22.0, 22.0),
                           frame, activityActive, border, surface);
      if (!badge.empty()) {
        const NSRect bubble = NSMakeRect(47.0, 7.0, 25.0, 24.0);
        [self fillRounded:bubble radius:24.0 fill:border border:border];
        NSMutableParagraphStyle *centered = [[NSMutableParagraphStyle alloc] init];
        centered.alignment = NSTextAlignmentCenter;
        NSString *value = [NSString stringWithUTF8String:badge.c_str()];
        [value drawInRect:NSMakeRect(47.0, 10.0, 25.0, 18.0)
            withAttributes:@{
              NSFontAttributeName : [NSFont boldSystemFontOfSize:11.0],
              NSForegroundColorAttributeName : surface,
              NSParagraphStyleAttributeName : centered,
            }];
      } else {
        [border setFill];
        [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(54.0, 15.0, 8.0, 8.0)]
            fill];
      }
    } else if (![self drawLogoInRect:NSMakeRect(28.0, 10.0, 18.0, 18.0)]) {
      [border setFill];
      [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(33.0, 15.0, 8.0, 8.0)]
          fill];
    }
    return;
  }

  const NSRect logo = NSMakeRect(16.0, 12.0, kIMCodesIndicatorLogoSize,
                                 kIMCodesIndicatorLogoSize);
  if (![self drawLogoInRect:logo]) {
    [border setFill];
    [[NSBezierPath bezierPathWithOvalInRect:NSInsetRect(logo, 5.0, 5.0)] fill];
  }

  const auto locale = IMCodesDetectMacosIndicatorLocale();
  NSMutableParagraphStyle *truncating = [[NSMutableParagraphStyle alloc] init];
  truncating.lineBreakMode = NSLineBreakByTruncatingTail;
  // Product name spelled out beside the mark, as on Windows.
  const std::string headingUtf8 =
      imcodes::remote_desktop::common::FormatLocalIndicatorHeading(locale);
  NSString *heading = [NSString stringWithUTF8String:headingUtf8.c_str()];
  [heading drawInRect:NSMakeRect(NSMaxX(logo) + 10.0, 13.0,
                                 NSWidth(client) - NSMaxX(logo) - 10.0 - 88.0,
                                 20.0)
       withAttributes:@{
         NSFontAttributeName : [NSFont systemFontOfSize:14.0
                                                 weight:NSFontWeightSemibold],
         NSForegroundColorAttributeName : IMCodesRgb(227, 247, 255),
         NSParagraphStyleAttributeName : truncating,
       }];

  // Counts only: nothing a requester sends can reach this surface.
  const std::string detailUtf8 =
      imcodes::remote_desktop::common::FormatLocalIndicatorDetail(
          locale, self.accessPaused != NO, self.viewers, self.controllers);
  NSString *detail = [NSString stringWithUTF8String:detailUtf8.c_str()];
  [detail drawInRect:NSMakeRect(18.0, 50.0, NSWidth(client) - 36.0, 18.0)
      withAttributes:@{
        NSFontAttributeName : [NSFont systemFontOfSize:12.0],
        NSForegroundColorAttributeName : IMCodesRgb(137, 177, 205),
        NSParagraphStyleAttributeName : truncating,
      }];

  const NSRect tuck = [self tuckRect];
  [self fillRounded:tuck
             radius:20.0
               fill:IMCodesRgb(10, 35, 55)
             border:IMCodesRgb(43, 111, 149)];
  NSMutableParagraphStyle *tuckCentered = [[NSMutableParagraphStyle alloc] init];
  tuckCentered.alignment = NSTextAlignmentCenter;
  [@"—" drawInRect:NSMakeRect(NSMinX(tuck), NSMinY(tuck) + 6.0,
                              NSWidth(tuck), NSHeight(tuck) - 6.0)
      withAttributes:@{
        NSFontAttributeName : [NSFont boldSystemFontOfSize:14.0],
        NSForegroundColorAttributeName : IMCodesRgb(119, 213, 255),
        NSParagraphStyleAttributeName : tuckCentered,
      }];

  const NSRect fold = [self collapseRect];
  [self fillRounded:fold
             radius:20.0
               fill:IMCodesRgb(10, 35, 55)
             border:IMCodesRgb(43, 111, 149)];
  NSString *foldChevron = [NSString
      stringWithFormat:@"%c",
                       imcodes::remote_desktop::common::LocalIndicatorCollapseChevron(
                           self.edge)];
  [foldChevron drawInRect:NSMakeRect(NSMinX(fold), NSMinY(fold) + 4.0,
                                     NSWidth(fold), NSHeight(fold) - 4.0)
           withAttributes:@{
             NSFontAttributeName : [NSFont boldSystemFontOfSize:17.0],
             NSForegroundColorAttributeName : IMCodesRgb(119, 213, 255),
             NSParagraphStyleAttributeName : tuckCentered,
           }];

  const NSRect stop = [self stopRect];
  const BOOL stopping = self.stopping;
  const BOOL confirming = self.confirmingStop;
  [self fillRounded:stop
             radius:24.0
               fill:(stopping ? IMCodesRgb(52, 63, 74) : IMCodesRgb(116, 29, 49))
             border:(stopping ? IMCodesRgb(88, 103, 117)
                              : IMCodesRgb(244, 80, 112))];
  NSMutableParagraphStyle *centered = [[NSMutableParagraphStyle alloc] init];
  centered.alignment = NSTextAlignmentCenter;
  centered.lineBreakMode = NSLineBreakByTruncatingTail;
  NSDictionary *buttonText = @{
    NSFontAttributeName : [NSFont systemFontOfSize:12.0 weight:NSFontWeightSemibold],
    NSForegroundColorAttributeName :
        (stopping ? IMCodesRgb(165, 179, 190) : IMCodesRgb(255, 236, 241)),
    NSParagraphStyleAttributeName : centered,
  };
  const std::string labelUtf8 =
      imcodes::remote_desktop::common::FormatLocalIndicatorStopLabel(
          locale, stopping != NO, confirming != NO);
  NSString *label = [NSString stringWithUTF8String:labelUtf8.c_str()];
  const CGFloat textHeight = [label sizeWithAttributes:buttonText].height;
  [label drawInRect:NSMakeRect(NSMinX(stop), NSMidY(stop) - textHeight / 2.0,
                               NSWidth(stop), textHeight)
     withAttributes:buttonText];
}

- (void)resetCursorRects {
  if (self.tucked || self.collapsed) {
    [self addCursorRect:self.bounds cursor:[NSCursor pointingHandCursor]];
    return;
  }
  [self addCursorRect:[self tuckRect] cursor:[NSCursor pointingHandCursor]];
  [self addCursorRect:[self collapseRect] cursor:[NSCursor pointingHandCursor]];
  [self addCursorRect:[self stopRect] cursor:[NSCursor pointingHandCursor]];
}

- (void)applyDragOriginForScreenPoint:(NSPoint)current {
  IMCodesLocalDisclosureController *owner = self.owner;
  if (owner == nil || self.window == nil) return;
  const NSRect curFrame = self.window.frame;
  const NSRect rawFrame = NSMakeRect(
      static_cast<CGFloat>(_gesture.origin_x) +
          (current.x - static_cast<CGFloat>(_gesture.press_x)),
      static_cast<CGFloat>(_gesture.origin_y) +
          (current.y - static_cast<CGFloat>(_gesture.press_y)),
      NSWidth(curFrame), NSHeight(curFrame));
  const NSRect clamped = [owner recordDragFrame:rawFrame screenPoint:current];
  [self.window setFrameOrigin:clamped.origin];
}

- (void)cancelActiveGesture {
  const bool wasDragging = _gesture.Cancel();
  if (wasDragging && self.owner != nil) {
    if (self.tucked) {
      [self.owner anchorToCorner];
    }
    [self.owner persistPlacementState];
  }
}

- (void)viewWillMoveToWindow:(NSWindow *)newWindow {
  if (newWindow == nil) {
    [self cancelActiveGesture];
  }
  [super viewWillMoveToWindow:newWindow];
}

- (void)cancelOperation:(id)sender {
  (void)sender;
  [self cancelActiveGesture];
}

- (void)mouseDown:(NSEvent *)event {
  if (self.window == nil) return;
  const NSPoint pt = IMCodesEventScreenPoint(self.window, event);
  const NSPoint origin = self.window.frame.origin;
  _gesture.BeginLeft(static_cast<int>(std::lround(pt.x)),
                     static_cast<int>(std::lround(pt.y)),
                     static_cast<int>(std::lround(origin.x)),
                     static_cast<int>(std::lround(origin.y)));
}

- (void)mouseDragged:(NSEvent *)event {
  if (!_gesture.left_down || self.window == nil) return;
  const NSPoint current = IMCodesEventScreenPoint(self.window, event);
  if (!_gesture.MoveLeft(static_cast<int>(std::lround(current.x)),
                         static_cast<int>(std::lround(current.y)))) {
    return;
  }
  [self applyDragOriginForScreenPoint:current];
}

- (void)mouseUp:(NSEvent *)event {
  IMCodesLocalDisclosureController *owner = self.owner;
  const NSPoint releasePt = IMCodesEventScreenPoint(self.window, event);
  const auto outcome =
      _gesture.EndLeft(static_cast<int>(std::lround(releasePt.x)),
                       static_cast<int>(std::lround(releasePt.y)));
  if (outcome == imcodes::remote_desktop::common::LocalIndicatorGestureTracker::
                     LeftReleaseOutcome::kIgnore ||
      owner == nil) {
    return;
  }
  if (outcome == imcodes::remote_desktop::common::LocalIndicatorGestureTracker::
                     LeftReleaseOutcome::kDrag) {
    [self applyDragOriginForScreenPoint:releasePt];
    if (self.tucked) {
      [owner anchorToCorner];
    }
    [owner persistPlacementState];
    return;
  }
  if (self.tucked) {
    [owner applyTucked:NO];
    return;
  }
  if (self.collapsed) {
    [owner applyCollapsed:NO persist:NO];
    [owner scheduleAutoCollapse];
    return;
  }
  const NSPoint point = [self convertPoint:event.locationInWindow fromView:nil];
  if (NSPointInRect(point, [self tuckRect])) {
    [owner applyTucked:YES];
  } else if (NSPointInRect(point, [self collapseRect])) {
    [owner applyCollapsed:YES persist:YES];
  } else if (NSPointInRect(point, [self stopRect]) && !self.stopping) {
    if (!self.confirmingStop) {
      self.confirmingStop = YES;
      [self setNeedsDisplay:YES];
      return;
    }
    self.stopping = YES;
    self.confirmingStop = NO;
    [self setNeedsDisplay:YES];
    [owner stopPressed:nil];
  } else {
    [owner openManagement];
  }
}

- (void)rightMouseDown:(NSEvent *)event {
  if (self.window == nil) return;
  const NSPoint pt = IMCodesEventScreenPoint(self.window, event);
  _gesture.BeginRight(static_cast<int>(std::lround(pt.x)),
                      static_cast<int>(std::lround(pt.y)));
}

- (void)rightMouseUp:(NSEvent *)event {
  IMCodesLocalDisclosureController *owner = self.owner;
  const NSPoint pt = IMCodesEventScreenPoint(self.window, event);
  if (!_gesture.EndRightAsClick(static_cast<int>(std::lround(pt.x)),
                                static_cast<int>(std::lround(pt.y)))) {
    return;
  }
  if (owner == nil || !self.collapsed || self.tucked) {
    return;
  }
  [owner applyTucked:YES];
}

@end


namespace imcodes::remote_desktop::macos {

int SelectMacosScreenIndexForAnchor(
    const std::vector<MacosScreenBounds> &screens,
    const common::LocalIndicatorAnchorState &anchor) noexcept {
  if (screens.empty()) return -1;
  const auto center = common::LocalIndicatorAnchorCenter(anchor);
  // Global top-down y converts back to AppKit y by negating.
  const double target_x = static_cast<double>(center.x);
  const double target_y = -static_cast<double>(center.y);
  for (std::size_t i = 0; i < screens.size(); ++i) {
    const auto &f = screens[i].frame;
    if (target_x >= static_cast<double>(f.x) &&
        target_x < static_cast<double>(f.x) + std::max(1, f.width) &&
        target_y >= static_cast<double>(f.y) &&
        target_y < static_cast<double>(f.y) + std::max(1, f.height)) {
      return static_cast<int>(i);
    }
  }
  std::size_t best_idx = 0;
  double best_dist_sq = 0.0;
  bool has_best = false;
  for (std::size_t i = 0; i < screens.size(); ++i) {
    const auto &v = screens[i].visible_frame;
    const double min_x = static_cast<double>(v.x);
    const double max_x = min_x + std::max(1, v.width);
    const double min_y = static_cast<double>(v.y);
    const double max_y = min_y + std::max(1, v.height);
    const double cx = std::clamp(target_x, min_x, max_x);
    const double cy = std::clamp(target_y, min_y, max_y);
    const double dx = target_x - cx;
    const double dy = target_y - cy;
    const double dist_sq = dx * dx + dy * dy;
    if (!has_best || dist_sq < best_dist_sq) {
      has_best = true;
      best_dist_sq = dist_sq;
      best_idx = i;
    }
  }
  return static_cast<int>(best_idx);
}

common::LocalIndicatorRect RestoreMacosAnchorFrameOnScreens(
    const std::vector<MacosScreenBounds> &screens,
    common::LocalIndicatorAnchorState *anchor_in_out, int width, int height,
    common::LocalIndicatorDisplayMode mode, int margin,
    std::size_t *selected_index_out) noexcept {
  common::LocalIndicatorAnchorState fallback_anchor{};
  common::LocalIndicatorAnchorState &anchor =
      anchor_in_out != nullptr ? *anchor_in_out : fallback_anchor;
  int idx = 0;
  common::LocalIndicatorRect visible{0, 0, 1280, 800};
  if (!screens.empty()) {
    idx = anchor.has_custom_position
              ? SelectMacosScreenIndexForAnchor(screens, anchor)
              : 0;
    if (idx < 0 || static_cast<std::size_t>(idx) >= screens.size()) {
      idx = 0;
    }
    visible = screens[static_cast<std::size_t>(idx)].visible_frame;
  }
  if (selected_index_out != nullptr) {
    *selected_index_out = static_cast<std::size_t>(idx);
  }
  const int safe_w = std::max(1, visible.width);
  const int safe_h = std::max(1, visible.height);
  const common::LocalIndicatorRect work{
      visible.x,
      -(visible.y + safe_h),
      safe_w,
      safe_h,
  };
  if (anchor.has_custom_position) {
    const auto clamped = common::LocalIndicatorClampOrigin(
        work, anchor.anchor_width, anchor.anchor_height, anchor.anchor_x,
        anchor.anchor_y);
    anchor.anchor_x = clamped.x;
    anchor.anchor_y = clamped.y;
    anchor.anchor_width = clamped.width;
    anchor.anchor_height = clamped.height;
  }
  const auto top_down = common::LocalIndicatorAnchorGeometry(
      work, width, height, mode, margin, anchor);
  return {
      top_down.x,
      -(top_down.y + top_down.height),
      top_down.width,
      top_down.height,
  };
}

namespace {


common::ReadinessState RunReadinessOnMainThreadSync(
    const std::function<common::ReadinessState()> &callback) {
  if ([NSThread isMainThread]) {
    return callback();
  }
  __block common::ReadinessState result = common::ReadinessState::kUnavailable;
  dispatch_sync(dispatch_get_main_queue(), ^{
    result = callback();
  });
  return result;
}

bool RunBoolOnMainThreadSync(const std::function<bool()> &callback) {
  if ([NSThread isMainThread]) {
    return callback();
  }
  __block bool result = false;
  dispatch_sync(dispatch_get_main_queue(), ^{
    result = callback();
  });
  return result;
}

void RunVoidOnMainThreadSync(const std::function<void()> &callback) {
  if ([NSThread isMainThread]) {
    callback();
    return;
  }
  dispatch_sync(dispatch_get_main_queue(), ^{
    callback();
  });
}

NSTextField *CreateFixedLabel(NSString *value, NSFont *font) {
  NSTextField *label = [NSTextField labelWithString:value];
  label.font = font;
  label.textColor = [NSColor labelColor];
  label.selectable = NO;
  label.editable = NO;
  return label;
}

class AppKitLocalDisclosureBackend final : public MacosLocalDisclosureBackend {
public:
  common::ReadinessState ProbeReadiness() noexcept override {
    return RunReadinessOnMainThreadSync([this]() noexcept {
      return controller_ != nil && controller_.window != nil &&
                     controller_.window.visible
                 ? common::ReadinessState::kReady
                 : common::ReadinessState::kUnavailable;
    });
  }

  bool Show(std::uint32_t viewers, std::uint32_t controllers,
            std::uint64_t generation,
            MacosDisclosureEventSink event_sink) noexcept override {
    return RunBoolOnMainThreadSync([this, viewers, controllers, generation,
                                    event_sink =
                                        std::move(event_sink)]() mutable {
      @try {
        if (controller_ == nil) {
          controller_ = [[IMCodesLocalDisclosureController alloc] init];
        }
        [controller_ setEventSink:std::move(event_sink) generation:generation];

        if (controller_.window == nil) {
          NSPanel *window = [[NSPanel alloc]
              initWithContentRect:NSMakeRect(0, 0, kIMCodesIndicatorExpandedWidth,
                                             kIMCodesIndicatorExpandedHeight)
                        styleMask:(NSWindowStyleMaskBorderless |
                                   NSWindowStyleMaskNonactivatingPanel)
                          backing:NSBackingStoreBuffered
                            defer:NO];
          if (window == nil || window.contentView == nil) {
            return false;
          }
          window.title = [NSString stringWithUTF8String:common::kAiDeskProductName];
          window.level = NSFloatingWindowLevel;
          window.releasedWhenClosed = NO;
          window.hidesOnDeactivate = NO;
          window.opaque = NO;
          window.backgroundColor = [NSColor clearColor];
          window.hasShadow = YES;
          window.becomesKeyOnlyIfNeeded = YES;
          window.collectionBehavior =
              NSWindowCollectionBehaviorCanJoinAllSpaces |
              NSWindowCollectionBehaviorFullScreenAuxiliary |
              NSWindowCollectionBehaviorStationary;
          window.delegate = controller_;

          IMCodesIndicatorView *indicator =
              [[IMCodesIndicatorView alloc] initWithFrame:window.contentView.bounds];
          indicator.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
          indicator.owner = controller_;
          window.contentView = indicator;

          // Kept for accessibility/state queries; the view draws the counts.
          NSTextField *viewer =
              CreateFixedLabel(@"", [NSFont systemFontOfSize:12.0]);
          NSTextField *controller =
              CreateFixedLabel(@"", [NSFont systemFontOfSize:12.0]);

          controller_.window = window;
          controller_.viewerLabel = viewer;
          controller_.controllerLabel = controller;
          controller_.indicatorView = indicator;
          box_->controller = controller_;
          // Always launch compact: never restore legacy persisted expanded state.
          indicator.collapsed = YES;
          indicator.tucked = NO;
          indicator.edge = imcodes::remote_desktop::common::LocalIndicatorEdge::kRight;
          [controller_ restorePlacementState];
        }

        const std::uint32_t previousViewers = controller_.indicatorView.viewers;
        const std::uint32_t previousControllers =
            controller_.indicatorView.controllers;
        controller_.indicatorView.accessPaused = access_paused_ ? YES : NO;
        controller_.indicatorView.viewers = viewers;
        controller_.indicatorView.controllers = controllers;
        controller_.indicatorView.stopping = NO;
        [controller_ refreshLocalizedDisclosureStrings];
        if (viewers == 0 && (previousViewers > 0 || previousControllers > 0)) {
          [controller_ applyCollapsed:YES persist:NO];
        }
        // Re-anchor on every show: the screen layout may have changed since.
        [controller_ ensureScreenParametersObserver];
        [controller_ anchorToCorner];
        [controller_.indicatorView setNeedsDisplay:YES];
        [controller_.window orderFrontRegardless];
        return [controller_.window isVisible] == YES;
      } @catch (NSException *) {
        MacosDisclosureEventSink failure_sink = event_sink;
        if (failure_sink) {
          failure_sink(MacosDisclosureEvent::kWindowFailed, generation);
        }
        return false;
      }
    });
  }

  void NotifyInputActivity() noexcept override {
    const std::weak_ptr<ControllerBox> weak_box = box_;
    dispatch_async(dispatch_get_main_queue(), ^{
      const std::shared_ptr<ControllerBox> locked = weak_box.lock();
      if (locked != nullptr && locked->controller != nil) {
        [locked->controller recordInputActivity];
      }
    });
  }

  void SetAccessPaused(bool paused) noexcept override {
    RunVoidOnMainThreadSync([this, paused]() noexcept {
      access_paused_ = paused;
      if (controller_ != nil && controller_.indicatorView != nil) {
        controller_.indicatorView.accessPaused = paused ? YES : NO;
        [controller_ refreshLocalizedDisclosureStrings];
        [controller_.indicatorView setNeedsDisplay:YES];
      }
    });
  }

  void Hide() noexcept override {
    RunVoidOnMainThreadSync([this]() noexcept {
      box_->controller = nil;
      if (controller_ != nil) {
        [controller_ hideWithoutEvent];
        controller_ = nil;
      }
    });
  }

private:
  struct ControllerBox {
    __strong IMCodesLocalDisclosureController *controller = nil;
  };
  bool access_paused_ = false;
  __strong IMCodesLocalDisclosureController *controller_ = nil;
  std::shared_ptr<ControllerBox> box_ = std::make_shared<ControllerBox>();
};

std::unique_ptr<MacosLocalDisclosureBackend> CreateSystemBackend() {
  return std::make_unique<AppKitLocalDisclosureBackend>();
}

struct DisclosureState {
  std::mutex mutex;
  MacosDisclosureStopAllRoutes stop_all_routes;
  bool alive = true;
  bool active = false;
  bool visible = false;
  bool stop_dispatched = false;
  std::uint64_t generation = 0;
};

bool FailClosed(const std::weak_ptr<DisclosureState> &weak_state,
                std::uint64_t generation) noexcept {
  const std::shared_ptr<DisclosureState> state = weak_state.lock();
  if (state == nullptr) {
    return false;
  }

  MacosDisclosureStopAllRoutes stop;
  {
    std::lock_guard lock(state->mutex);
    if (!state->alive || !state->active || state->generation != generation ||
        state->stop_dispatched) {
      return false;
    }
    state->visible = false;
    state->active = false;
    state->stop_dispatched = true;
    stop = state->stop_all_routes;
  }
  if (stop) {
    // Pinned WebRTC compiles this component with -fno-exceptions. The
    // route-stop boundary is required to be non-throwing.
    stop(generation);
  }
  return true;
}

} // namespace

class MacosLocalDisclosureAdapter::Impl {
public:
  Impl(std::unique_ptr<MacosLocalDisclosureBackend> backend,
       MacosDisclosureStopAllRoutes stop_all_routes,
       MacosLocalDisclosureOptions options)
      : backend_(std::move(backend)), options_(NormalizeOptions(options)),
        state_(std::make_shared<DisclosureState>()) {
    state_->stop_all_routes = std::move(stop_all_routes);
  }

  ~Impl() {
    Hide();
    std::lock_guard lock(state_->mutex);
    state_->alive = false;
    state_->stop_all_routes = {};
  }

  bool BeginSession(std::uint64_t generation) {
    if (generation == 0 || backend_ == nullptr) {
      return false;
    }
    bool had_surface = false;
    {
      std::lock_guard lock(state_->mutex);
      if (!state_->stop_all_routes || generation <= state_->generation) {
        return false;
      }
      had_surface = state_->active || state_->visible;
      state_->generation = generation;
      state_->active = true;
      state_->visible = false;
      state_->stop_dispatched = false;
    }
    if (had_surface) {
      backend_->Hide();
    }
    return true;
  }

  common::ReadinessState ProbeReadiness() {
    std::uint64_t generation = 0;
    {
      std::lock_guard lock(state_->mutex);
      if (!state_->alive || !state_->active || !state_->visible) {
        return common::ReadinessState::kUnavailable;
      }
      generation = state_->generation;
    }

    if (backend_->ProbeReadiness() == common::ReadinessState::kReady) {
      std::lock_guard lock(state_->mutex);
      return state_->alive && state_->active && state_->visible &&
                     state_->generation == generation
                 ? common::ReadinessState::kReady
                 : common::ReadinessState::kUnavailable;
    }

    FailClosed(state_, generation);
    backend_->Hide();
    return common::ReadinessState::kUnavailable;
  }

  bool Show(std::uint32_t viewers, std::uint32_t controllers) {
    if (viewers > options_.max_viewers ||
        controllers > options_.max_controllers || controllers > viewers) {
      return false;
    }

    std::uint64_t generation = 0;
    {
      std::lock_guard lock(state_->mutex);
      if (!state_->alive || !state_->active || state_->stop_dispatched) {
        return false;
      }
      generation = state_->generation;
    }

    const std::weak_ptr<DisclosureState> weak_state = state_;
    const bool shown = backend_->Show(
        viewers, controllers, generation,
        [weak_state](MacosDisclosureEvent, std::uint64_t event_generation) {
          FailClosed(weak_state, event_generation);
        });
    if (!shown ||
        backend_->ProbeReadiness() != common::ReadinessState::kReady) {
      FailClosed(state_, generation);
      backend_->Hide();
      return false;
    }

    bool still_current = false;
    {
      std::lock_guard lock(state_->mutex);
      still_current = state_->alive && state_->active &&
                      !state_->stop_dispatched &&
                      state_->generation == generation;
      if (still_current) {
        state_->visible = true;
      }
    }
    if (!still_current) {
      backend_->Hide();
      return false;
    }
    return true;
  }

  void Hide() noexcept {
    bool had_surface = false;
    {
      std::lock_guard lock(state_->mutex);
      had_surface = state_->active || state_->visible;
      state_->active = false;
      state_->visible = false;
      state_->stop_dispatched = true;
    }
    if (had_surface && backend_ != nullptr) {
      backend_->Hide();
    }
  }

  void NotifyInputActivity() noexcept {
    {
      std::lock_guard lock(state_->mutex);
      if (!state_->alive || !state_->active || !state_->visible ||
          state_->stop_dispatched) {
        return;
      }
    }
    if (backend_ != nullptr) {
      backend_->NotifyInputActivity();
    }
  }

  void SetAccessPaused(bool paused) noexcept {
    {
      std::lock_guard lock(state_->mutex);
      if (!state_->alive) {
        return;
      }
    }
    if (backend_ != nullptr) {
      backend_->SetAccessPaused(paused);
    }
  }

  void ReportProcessCrash(std::uint64_t generation) noexcept {
    if (FailClosed(state_, generation) && backend_ != nullptr) {
      backend_->Hide();
    }
  }

  bool IsVisible() const noexcept {
    std::lock_guard lock(state_->mutex);
    return state_->alive && state_->active && state_->visible;
  }

  std::uint64_t generation() const noexcept {
    std::lock_guard lock(state_->mutex);
    return state_->generation;
  }

private:
  static MacosLocalDisclosureOptions
  NormalizeOptions(MacosLocalDisclosureOptions options) noexcept {
    if (options.max_viewers == 0 ||
        options.max_viewers > kMacosDisclosureMaxViewers) {
      options.max_viewers = kMacosDisclosureMaxViewers;
    }
    if (options.max_controllers == 0 ||
        options.max_controllers > kMacosDisclosureMaxControllers) {
      options.max_controllers = kMacosDisclosureMaxControllers;
    }
    return options;
  }

  std::unique_ptr<MacosLocalDisclosureBackend> backend_;
  MacosLocalDisclosureOptions options_;
  std::shared_ptr<DisclosureState> state_;
};

MacosLocalDisclosureAdapter::MacosLocalDisclosureAdapter(
    MacosDisclosureStopAllRoutes stop_all_routes,
    MacosLocalDisclosureOptions options)
    : MacosLocalDisclosureAdapter(CreateSystemBackend(),
                                  std::move(stop_all_routes), options) {}

MacosLocalDisclosureAdapter::MacosLocalDisclosureAdapter(
    std::unique_ptr<MacosLocalDisclosureBackend> backend,
    MacosDisclosureStopAllRoutes stop_all_routes,
    MacosLocalDisclosureOptions options)
    : impl_(std::make_unique<Impl>(std::move(backend),
                                   std::move(stop_all_routes), options)) {}

MacosLocalDisclosureAdapter::~MacosLocalDisclosureAdapter() = default;

bool MacosLocalDisclosureAdapter::BeginSession(std::uint64_t generation) {
  return impl_->BeginSession(generation);
}

void MacosLocalDisclosureAdapter::ReportProcessCrash(
    std::uint64_t generation) noexcept {
  impl_->ReportProcessCrash(generation);
}

bool MacosLocalDisclosureAdapter::IsVisible() const noexcept {
  return impl_->IsVisible();
}

std::uint64_t MacosLocalDisclosureAdapter::generation() const noexcept {
  return impl_->generation();
}

common::ReadinessState MacosLocalDisclosureAdapter::ProbeReadiness() {
  return impl_->ProbeReadiness();
}

bool MacosLocalDisclosureAdapter::Show(std::uint32_t viewers,
                                       std::uint32_t controllers) {
  return impl_->Show(viewers, controllers);
}

void MacosLocalDisclosureAdapter::Hide() noexcept { impl_->Hide(); }

void MacosLocalDisclosureAdapter::NotifyInputActivity() noexcept {
  impl_->NotifyInputActivity();
}

void MacosLocalDisclosureAdapter::SetAccessPaused(bool paused) noexcept {
  impl_->SetAccessPaused(paused);
}

DisclosureStartupOutcome RunDisclosureStartup(
    MacosLocalDisclosureAdapter& adapter,
    std::uint64_t generation,
    std::uint32_t viewers,
    std::uint32_t controllers) noexcept {
  if (!adapter.BeginSession(generation)) {
    return DisclosureStartupOutcome::kBeginSessionFailed;
  }
  if (!adapter.Show(viewers, controllers)) {
    // Show owns fail-closed cleanup for backend refusal and in-Show failure.
    // Hide is idempotent and also covers future Show implementations that
    // reject before acquiring a backend surface.
    adapter.Hide();
    return DisclosureStartupOutcome::kShowFailed;
  }
  if (!adapter.IsVisible()) {
    adapter.Hide();
    return DisclosureStartupOutcome::kNotVisible;
  }
  if (adapter.ProbeReadiness() != common::ReadinessState::kReady) {
    adapter.Hide();
    return DisclosureStartupOutcome::kReadinessLost;
  }
  return DisclosureStartupOutcome::kVisibleAndReady;
}

int RunDisclosureProcessAfterStartup(
    DisclosureStartupOutcome outcome,
    std::uint64_t generation,
    bool probe_only,
    MacosLocalDisclosureAdapter& adapter,
    DisclosureProcessCallbacks callbacks) {
  if (outcome != DisclosureStartupOutcome::kVisibleAndReady) {
    if (callbacks.emit_failed) {
      callbacks.emit_failed(generation);
    }
    return EX_UNAVAILABLE;
  }

  if (probe_only) {
    if (callbacks.report_probe_success) {
      callbacks.report_probe_success();
    }
    adapter.Hide();
    return EX_OK;
  }

  if (!callbacks.emit_ready || !callbacks.emit_ready(generation)) {
    adapter.Hide();
    return EX_IOERR;
  }
  if (!callbacks.run_visible_loop) {
    adapter.Hide();
    return EX_IOERR;
  }
  const int exit_code = callbacks.run_visible_loop();
  adapter.Hide();
  return exit_code;
}

} // namespace imcodes::remote_desktop::macos
