#include "linux_x11_backend.h"
#include "../remote-desktop-common/aidesk_product_name.h"
#include "../remote-desktop-common/brand_logo_generated.h"
#include "../remote-desktop-common/data_channel_constants.h"
#include "../remote-desktop-common/local_indicator_visuals.h"
#include "../posix-shared/local_management_open_window_posix.h"

#include <chrono>
#include <algorithm>
#include <iterator>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cctype>
#include <ctime>
#include <cerrno>
#include <fcntl.h>
#include <utility>
#include <vector>
#include <sys/stat.h>
#include <unistd.h>
#include <sys/wait.h>

#include <X11/XKBlib.h>
#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/extensions/XTest.h>
#include <X11/extensions/Xfixes.h>
#include <X11/extensions/Xrandr.h>
#include <X11/extensions/XShm.h>
#include <X11/extensions/shape.h>
#include <X11/keysym.h>

namespace imcodes::remote_desktop::linux_platform {
namespace {

using common::CapturedFrame;
using common::DesktopTopology;
using common::DisplayTopology;
using common::PixelSize;
using common::ReadinessState;

Display* Dpy(const std::shared_ptr<X11Connection>& connection) noexcept {
  return connection ? static_cast<Display*>(connection->display()) : nullptr;
}

std::int64_t NowMicroseconds() noexcept {
  return std::chrono::duration_cast<std::chrono::microseconds>(
             std::chrono::steady_clock::now().time_since_epoch())
      .count();
}

/** Owns the XImage that backs a captured frame so no extra copy is needed. */
class XImageStorage final : public common::FrameStorage {
 public:
  explicit XImageStorage(XImage* image) noexcept : image_(image) {}
  ~XImageStorage() override {
    if (image_ != nullptr) XDestroyImage(image_);
  }

  XImageStorage(const XImageStorage&) = delete;
  XImageStorage& operator=(const XImageStorage&) = delete;

  [[nodiscard]] const std::byte* data() const noexcept override {
    return reinterpret_cast<const std::byte*>(image_->data);
  }
  [[nodiscard]] std::size_t size() const noexcept override {
    return static_cast<std::size_t>(image_->bytes_per_line) *
           static_cast<std::size_t>(image_->height);
  }

 private:
  XImage* image_ = nullptr;
};

/**
 * The browser's physical KeyboardEvent.code ("Digit1", "KeyA", "Enter", ...)
 * for one named/punctuation/modifier/navigation key, translated to the X11
 * keysym NAME string XStringToKeysym expects. Mirrors cg_event_input_adapter
 * .mm's kNamedKeys table on macOS entry-for-entry (same DOM code coverage) --
 * that file maps the same input straight to a native CGKeyCode; this one
 * maps it to an X11 keysym name instead and lets the existing
 * XStringToKeysym/EnsureScratchKeycodeFor machinery below resolve the actual
 * keycode, since an X11 keysym (not a raw keycode) is the layout-portable
 * abstraction here. A handful of entries (Delete, End, Escape, Home, Insert,
 * Tab) already equal their own X11 name and so are already handled by the
 * plain XStringToKeysym try in KeySymForName below before this table is even
 * consulted -- included anyway so this is a complete, directly auditable
 * port of the macOS list, not a subset that silently drifts from it.
 *
 * ScrollLock is the one entry beyond the macOS list: the browser's key
 * allowlist (isRemoteDesktopKeyAllowed, web/src/remote-desktop-client.ts)
 * sends it, X11 names it Scroll_Lock, and an unresolved key is an adapter
 * failure that ends the whole session, not a dropped keystroke.
 *
 * A linear scan over 43 entries on a human keypress is not a hot path; kept
 * as plain data rather than a sorted/binary-searched table (or a
 * function-local static std::map, which macOS's own comment explains is an
 * exit-time-destructor hazard) purely to keep this diff small and obviously
 * correct.
 */
const char* NamedCodeKeysymName(std::string_view code) noexcept {
  static constexpr std::pair<std::string_view, const char*> kNamedKeys[] = {
      {"AltLeft", "Alt_L"},
      {"AltRight", "Alt_R"},
      {"ArrowDown", "Down"},
      {"ArrowLeft", "Left"},
      {"ArrowRight", "Right"},
      {"ArrowUp", "Up"},
      {"Backquote", "grave"},
      {"Backslash", "backslash"},
      {"Backspace", "BackSpace"},
      {"BracketLeft", "bracketleft"},
      {"BracketRight", "bracketright"},
      {"CapsLock", "Caps_Lock"},
      {"Comma", "comma"},
      {"ControlLeft", "Control_L"},
      {"ControlRight", "Control_R"},
      {"Delete", "Delete"},
      {"End", "End"},
      {"Enter", "Return"},
      {"Equal", "equal"},
      {"Escape", "Escape"},
      {"Home", "Home"},
      {"Insert", "Insert"},
      {"MetaLeft", "Super_L"},
      {"MetaRight", "Super_R"},
      {"Minus", "minus"},
      {"NumLock", "Num_Lock"},
      {"NumpadAdd", "KP_Add"},
      {"NumpadDecimal", "KP_Decimal"},
      {"NumpadDivide", "KP_Divide"},
      {"NumpadEnter", "KP_Enter"},
      {"NumpadMultiply", "KP_Multiply"},
      {"NumpadSubtract", "KP_Subtract"},
      {"PageDown", "Next"},
      {"PageUp", "Prior"},
      {"Period", "period"},
      {"Quote", "apostrophe"},
      {"ScrollLock", "Scroll_Lock"},
      {"Semicolon", "semicolon"},
      {"ShiftLeft", "Shift_L"},
      {"ShiftRight", "Shift_R"},
      {"Slash", "slash"},
      {"Space", "space"},
      {"Tab", "Tab"},
  };
  for (const auto& entry : kNamedKeys) {
    if (entry.first == code) return entry.second;
  }
  return nullptr;
}

/**
 * Map a protocol key name to an X keysym.
 *
 * Named keys go through XStringToKeysym; a single character falls back to its
 * literal keysym so EmitText's ASCII fast path works without a lookup table.
 *
 * EmitKey's caller (HandleDataChannelMessage, linux_remote_desktop_session.cc)
 * feeds this function message.keyboard.code -- the browser's physical
 * KeyboardEvent.code, e.g. "Digit1"/"KeyA"/"Enter" -- not .key, exactly like
 * the macOS adapter's own EmitKey call does (see cg_event_input_adapter.mm).
 * A physical key TRANSITION should mean the same physical key regardless of
 * which modifiers happen to be held, which is what .code (not the
 * modifier/layout-dependent .key) represents.
 *
 * Before the two algorithmic branches and the NamedCodeKeysymName table
 * below existed, NEITHER of the two tries above could ever resolve a DOM
 * code: XStringToKeysym only knows X11's own keysym names, and the
 * single-character fallback never fires for a multi-character code string
 * like "Digit1". EmitKey returned false for every plain (non-text) key
 * transition as a result -- confirmed live as the actual cause of an "any
 * physical keypress kills the session instantly" regression: false
 * propagates through InputLedger::ApplyKey to SessionCore::HandleLedgerResult
 * as InputResult::kAdapterFailure, which SessionCore::ReportAdapterFailure
 * treats as unrecoverable and tears the whole session down via Stop() --
 * not merely drops the one keystroke. Text input (EmitText, IME/paste) was
 * never affected; it never reaches this path.
 */
KeySym KeySymForName(std::string_view key) noexcept {
  const std::string name(key);
  KeySym symbol = XStringToKeysym(name.c_str());
  if (symbol != NoSymbol) return symbol;
  if (name.size() == 1) return static_cast<KeySym>(name[0]);
  if (name.size() == 4 && name[0] == 'K' && name[1] == 'e' && name[2] == 'y' &&
      name[3] >= 'A' && name[3] <= 'Z') {
    // "KeyA".."KeyZ" -> the lowercase letter itself; X11/XTest applies
    // Shift from whatever modifier keys are separately held, the same way a
    // real keyboard would, rather than this needing to ask for the
    // currently-shifted symbol directly.
    return static_cast<KeySym>(name[3] - 'A' + 'a');
  }
  if (name.size() == 6 && name.compare(0, 5, "Digit") == 0 && name[5] >= '0' &&
      name[5] <= '9') {
    return static_cast<KeySym>(name[5]);
  }
  if (name.size() == 7 && name.compare(0, 6, "Numpad") == 0 &&
      name[6] >= '0' && name[6] <= '9') {
    const char kp_name[5] = {'K', 'P', '_', name[6], '\0'};
    return XStringToKeysym(kp_name);
  }
  if (const char* named = NamedCodeKeysymName(name); named != nullptr) {
    return XStringToKeysym(named);
  }
  return NoSymbol;
}

/**
 * Decode ONE Unicode codepoint starting at text[index], UTF-8. Returns the
 * codepoint and advances *consumed past the bytes it used. A malformed or
 * truncated sequence (a bare continuation byte, a lead byte with no/invalid
 * continuations, an overlong encoding's lead byte) returns codepoint 0 with
 * *consumed = 1 -- always makes forward progress by at least one byte, so a
 * corrupt string can never spin the caller's loop forever, and 0 is never a
 * real character EmitText needs to type (U+0000 cannot occur in the bounded,
 * validated protocol text this is fed -- see json_protocol.h's
 * ReadBoundedString/the shared isBoundedString validator).
 */
std::uint32_t DecodeUtf8Codepoint(std::string_view text, std::size_t index,
                                  std::size_t* consumed) noexcept {
  *consumed = 1;
  const auto byte_at = [&](std::size_t offset) -> std::uint8_t {
    return static_cast<std::uint8_t>(text[index + offset]);
  };
  const std::uint8_t lead = byte_at(0);
  int extra = 0;
  std::uint32_t codepoint = 0;
  if ((lead & 0x80) == 0x00) {
    return lead;
  } else if ((lead & 0xE0) == 0xC0) {
    extra = 1;
    codepoint = lead & 0x1F;
  } else if ((lead & 0xF0) == 0xE0) {
    extra = 2;
    codepoint = lead & 0x0F;
  } else if ((lead & 0xF8) == 0xF0) {
    extra = 3;
    codepoint = lead & 0x07;
  } else {
    return 0;  // A continuation byte or invalid lead byte on its own.
  }
  if (index + static_cast<std::size_t>(extra) >= text.size()) return 0;
  for (int i = 1; i <= extra; ++i) {
    const std::uint8_t continuation = byte_at(static_cast<std::size_t>(i));
    if ((continuation & 0xC0) != 0x80) return 0;  // Not a continuation byte.
    codepoint = (codepoint << 6) | (continuation & 0x3F);
  }
  *consumed = static_cast<std::size_t>(extra) + 1;
  return codepoint;
}

/**
 * The keysym that types one Unicode codepoint. keysymdef.h: Latin-1 keysyms
 * equal their codepoint, and every other character "has already a keysym
 * defined algorithmically" as 0x01000000 + codepoint -- confirmed live against
 * a real X server: XStringToKeysym("U4E2D") returns exactly 0x1004e2d.
 */
KeySym KeysymForCodepoint(std::uint32_t codepoint) noexcept {
  return codepoint <= 0xFF ? static_cast<KeySym>(codepoint)
                           : static_cast<KeySym>(0x01000000u | codepoint);
}

/** Protocol button names to X button numbers. Wheel is emitted separately. */
unsigned int ButtonNumber(std::string_view button) noexcept {
  if (button == "left") return 1;
  if (button == "middle") return 2;
  if (button == "right") return 3;
  if (button == "back") return 8;
  if (button == "forward") return 9;
  return 0;
}

}  // namespace

// ── X11Connection ──────────────────────────────────────────────────────────

std::shared_ptr<X11Connection> X11Connection::Open(std::string_view display_name) {
  // X11CaptureAdapter polls on its own background thread while input/
  // clipboard calls happen on whichever thread the caller drives the session
  // from, all against this one shared Display*. XInitThreads() makes Xlib's
  // own locking cover that, and it must run before the FIRST XOpenDisplay
  // call in the process -- calling it here, unconditionally, is safe: Xlib
  // documents repeat calls as a no-op after the first.
  XInitThreads();
  const std::string name(display_name);
  Display* display = XOpenDisplay(name.empty() ? nullptr : name.c_str());
  if (display == nullptr) return nullptr;

  std::shared_ptr<X11Connection> connection(new X11Connection());
  connection->display_ = display;

  int event_base = 0;
  int error_base = 0;
  int major = 0;
  int minor = 0;
  connection->has_xtest_ =
      XTestQueryExtension(display, &event_base, &error_base, &major, &minor) == True;
  int xfixes_event_base = 0;
  int xfixes_error_base = 0;
  connection->has_xfixes_ =
      XFixesQueryExtension(display, &xfixes_event_base, &xfixes_error_base) == True;
  connection->xfixes_event_base_ = connection->has_xfixes_ ? xfixes_event_base : 0;
  connection->has_randr_ = XRRQueryExtension(display, &event_base, &error_base) == True;
  connection->has_xshm_ = XShmQueryExtension(display) == True;
  return connection;
}

X11Connection::~X11Connection() {
  if (display_ != nullptr) XCloseDisplay(static_cast<Display*>(display_));
}

SessionFacts X11Connection::MeasureFacts() const noexcept {
  SessionFacts facts;
  const char* wayland = std::getenv("WAYLAND_DISPLAY");
  facts.display_server = (wayland != nullptr && wayland[0] != '\0')
      ? DisplayServer::kWayland
      : DisplayServer::kX11;
  // A server we opened and can drive is the graphical session under test.
  facts.graphical_session_present = display_ != nullptr;
  const char* bus = std::getenv("DBUS_SESSION_BUS_ADDRESS");
  facts.session_bus_present = bus != nullptr && bus[0] != '\0';
  facts.xtest_present = has_xtest_;
  facts.xfixes_present = has_xfixes_;
  facts.randr_present = has_randr_;
  return facts;
}

// ── X11CaptureAdapter ──────────────────────────────────────────────────────

X11CaptureAdapter::X11CaptureAdapter(std::shared_ptr<X11Connection> connection) noexcept
    : connection_(std::move(connection)) {}

X11CaptureAdapter::~X11CaptureAdapter() { Stop(); }

ReadinessState X11CaptureAdapter::ProbeReadiness() {
  Display* display = Dpy(connection_);
  if (display == nullptr) return ReadinessState::kUnavailable;
  return ProbeCaptureReadiness(connection_->MeasureFacts());
}

bool X11CaptureAdapter::CaptureOnce(const DisplayTopology& display_topology,
                                    CapturedFrame* frame) {
  Display* display = Dpy(connection_);
  if (display == nullptr || frame == nullptr) return false;

  Window root = DefaultRootWindow(display);
  XWindowAttributes attributes;
  if (XGetWindowAttributes(display, root, &attributes) == 0) return false;

  unsigned int width = static_cast<unsigned int>(attributes.width);
  unsigned int height = static_cast<unsigned int>(attributes.height);
  if (display_topology.encoded_pixels.IsValid()) {
    width = std::min(width, display_topology.encoded_pixels.width);
    height = std::min(height, display_topology.encoded_pixels.height);
  }
  if (width == 0 || height == 0) return false;

  // XShm would avoid the server-side copy, but plain XGetImage keeps the
  // fallback dependency-light and correct on every server; the shared-memory
  // path is reported by has_xshm() for a later optimisation.
  XImage* image = XGetImage(display, root, 0, 0, width, height, AllPlanes, ZPixmap);
  if (image == nullptr) return false;
  if (image->bits_per_pixel != 32) {
    // The common frame contract is BGRA8888. Refuse rather than hand back a
    // frame in a layout the encoder would misread.
    XDestroyImage(image);
    return false;
  }

  frame->encoded_pixels = PixelSize{width, height};
  frame->pixel_format = common::PixelFormat::kBgra8888;
  frame->row_bytes = static_cast<std::uint32_t>(image->bytes_per_line);
  frame->capture_time_us = NowMicroseconds();
  frame->storage = std::make_shared<XImageStorage>(image);
  return true;
}

bool X11CaptureAdapter::SetFrameRate(std::uint32_t fps) {
  const std::uint32_t clamped =
      fps == 0 ? 240u : std::clamp<std::uint32_t>(fps, 5u, 240u);
  target_fps_.store(clamped, std::memory_order_release);
  return true;
}

bool X11CaptureAdapter::Start(const DisplayTopology& display_topology,
                              common::CapturedFrameSink sink) {
  if (ProbeReadiness() != ReadinessState::kReady || !sink) return false;
  if (running_.exchange(true)) return false;  // already started
  CapturedFrame frame;
  if (!CaptureOnce(display_topology, &frame)) {
    running_ = false;
    return false;
  }
  sink(frame);
  // The first frame is delivered synchronously so a caller (e.g. a
  // qualification harness) learns immediately whether capture actually
  // works; the poll thread then keeps the feed alive for as long as a real
  // session runs.
  poll_thread_ = std::thread(&X11CaptureAdapter::PollLoop, this,
                             display_topology, std::move(sink));
  return true;
}

void X11CaptureAdapter::PollLoop(DisplayTopology display,
                                 common::CapturedFrameSink sink) {
  while (running_.load(std::memory_order_relaxed)) {
    const auto tick_started = std::chrono::steady_clock::now();
    CapturedFrame frame;
    if (CaptureOnce(display, &frame)) sink(frame);
    const std::uint32_t fps = std::clamp<std::uint32_t>(
        target_fps_.load(std::memory_order_relaxed), 5u, 240u);
    const auto interval = std::chrono::microseconds(1'000'000 / fps);
    const auto elapsed = std::chrono::steady_clock::now() - tick_started;
    if (elapsed < interval) {
      std::this_thread::sleep_for(interval - elapsed);
    } else {
      std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
  }
}

void X11CaptureAdapter::Stop() noexcept {
  running_ = false;
  if (poll_thread_.joinable()) poll_thread_.join();
}

// ── X11InputAdapter ────────────────────────────────────────────────────────

X11InputAdapter::X11InputAdapter(std::shared_ptr<X11Connection> connection) noexcept
    : connection_(std::move(connection)) {}

X11InputAdapter::~X11InputAdapter() { ReleaseAllEmittedState(); }

ReadinessState X11InputAdapter::ProbeReadiness() {
  Display* display = Dpy(connection_);
  if (display == nullptr) return ReadinessState::kUnavailable;
  return ProbeInputReadiness(connection_->MeasureFacts());
}

bool X11InputAdapter::MovePointer(const common::LogicalPoint& point) {
  Display* display = Dpy(connection_);
  if (display == nullptr || !connection_->has_xtest()) return false;
  if (XTestFakeMotionEvent(display, -1, static_cast<int>(point.x),
                           static_cast<int>(point.y), 0) == 0) {
    return false;
  }
  XSync(display, False);
  if (on_activity_) on_activity_();
  return true;
}

/**
 * A keysym with no keycode in the CURRENT layout (every CJK/non-Latin
 * character, on a plain US/Xvfb layout) cannot be typed via
 * XTestFakeKeyEvent no matter how correctly it was computed -- confirmed
 * live: XKeysymToKeycode returns 0 for a verified-correct Unicode keysym on
 * an unmodified Xvfb layout. xdotool solves the identical problem the same
 * way this does: temporarily remap one scratch keycode (this display's own
 * highest keycode, from XDisplayKeycodes) to the target keysym via
 * XChangeKeyboardMapping, then explicitly drain and process the MappingNotify
 * it generates (XRefreshKeyboardMapping -- Xlib's own documented mechanism;
 * XSync alone is not enough, confirmed live: it guarantees the SERVER
 * processed the change but not that Xlib's own client-side keysym cache
 * reflects it yet) before reusing that keycode. Cached by
 * scratch_mapped_keysym_ so a run of the same character (or simple repeats)
 * does not re-remap every single keystroke; a DIFFERENT target keysym still
 * costs one remap, same as the first character ever typed.
 */
unsigned long X11InputAdapter::EnsureScratchKeycodeFor(unsigned long symbol_value) {
  Display* display = Dpy(connection_);
  if (display == nullptr) return 0;
  const KeySym symbol = static_cast<KeySym>(symbol_value);
  [[maybe_unused]] int min_keycode = 0;
  int max_keycode = 0;
  XDisplayKeycodes(display, &min_keycode, &max_keycode);
  if (max_keycode <= 0) return 0;
  const KeyCode scratch = static_cast<KeyCode>(max_keycode);
  if (scratch_mapped_keysym_ == symbol_value) {
    // Still exactly what we last mapped there; no server round trip needed.
    return scratch;
  }
  // XChangeKeyboardMapping's own return value is not a reliable success
  // signal (confirmed live: checking it for == 0 as "failure" caused this
  // function to wrongly reject a remap that, per the very next
  // XKeysymToKeycode readback below, had genuinely taken effect -- X11's own
  // convention is that a real protocol error surfaces asynchronously via the
  // error handler, not synchronously via this call's return). The
  // MappingNotify-drained XKeysymToKeycode readback a few lines down is the
  // one signal actually trusted here, matching this file's own established
  // "prove it against real server state" rule.
  // The same keysym on both shift levels: a single-keysym entry lets Xlib
  // derive a case pair for it (an uppercase letter mapped alone came back
  // lowercase), and Shift may be held while this is typed.
  KeySym new_map[2] = {symbol, symbol};
  XChangeKeyboardMapping(display, scratch, 2, new_map, 1);
  XSync(display, False);
  // MappingNotify is delivered to every client automatically (no
  // XSelectInput needed); draining and processing it via
  // XRefreshKeyboardMapping is what actually keeps Xlib's OWN client-side
  // keysym cache in sync -- XSync alone only guarantees the server has
  // processed the change, not that this process's cache reflects it yet.
  // See this function's own header comment for the live evidence this
  // mattered in practice.
  XEvent mapping_event;
  while (XCheckTypedEvent(display, MappingNotify, &mapping_event)) {
    XRefreshKeyboardMapping(&mapping_event.xmapping);
  }
  if (XKeysymToKeycode(display, symbol) != scratch) {
    // The server did not actually accept the remap (should not happen given
    // the live probe this design was verified against, but EmitKey's own
    // caller-facing contract is "false means genuinely not typeable", never
    // a silent wrong character).
    scratch_mapped_keysym_ = 0;
    return 0;
  }
  scratch_mapped_keysym_ = symbol_value;
  return scratch;
}

bool X11InputAdapter::EmitKey(std::string_view key, bool pressed) {
  Display* display = Dpy(connection_);
  if (display == nullptr || !connection_->has_xtest()) return false;
  const KeySym symbol = KeySymForName(key);
  if (symbol == NoSymbol) return false;
  KeyCode code = XKeysymToKeycode(display, symbol);
  if (code == 0) {
    code = static_cast<KeyCode>(EnsureScratchKeycodeFor(static_cast<unsigned long>(symbol)));
    if (code == 0) return false;
  }
  if (XTestFakeKeyEvent(display, code, pressed ? True : False, 0) == 0) return false;
  XSync(display, False);
  if (pressed) held_keys_.insert(code);
  else held_keys_.erase(code);
  if (on_activity_) on_activity_();
  return true;
}

bool X11InputAdapter::EmitButton(std::string_view button, bool pressed) {
  Display* display = Dpy(connection_);
  if (display == nullptr || !connection_->has_xtest()) return false;
  const unsigned int number = ButtonNumber(button);
  if (number == 0) return false;
  if (XTestFakeButtonEvent(display, number, pressed ? True : False, 0) == 0) return false;
  XSync(display, False);
  if (pressed) held_buttons_.insert(number);
  else held_buttons_.erase(number);
  if (on_activity_) on_activity_();
  return true;
}

bool X11InputAdapter::EmitWheel(double delta_x, double delta_y) {
  Display* display = Dpy(connection_);
  if (display == nullptr || !connection_->has_xtest()) return false;
  // X11 models wheel notches as button 4/5 (vertical) and 6/7 (horizontal).
  // Each notch is a press/release pair and is never left held.
  const auto emit = [&](unsigned int number, int notches) {
    for (int i = 0; i < notches; ++i) {
      XTestFakeButtonEvent(display, number, True, 0);
      XTestFakeButtonEvent(display, number, False, 0);
    }
  };
  if (delta_y != 0.0) {
    emit(delta_y > 0 ? 4 : 5, static_cast<int>(std::abs(delta_y)));
  }
  if (delta_x != 0.0) {
    emit(delta_x > 0 ? 7 : 6, static_cast<int>(std::abs(delta_x)));
  }
  XSync(display, False);
  if (on_activity_) on_activity_();
  return true;
}

bool X11InputAdapter::TapKeysym(unsigned long symbol_value) {
  Display* display = Dpy(connection_);
  if (display == nullptr) return false;
  const KeySym symbol = static_cast<KeySym>(symbol_value);
  KeyCode code = XKeysymToKeycode(display, symbol);
  bool shift = false;
  if (code != 0) {
    // XKeysymToKeycode finds the key but not the level: "A" and "a" share a
    // key, "!" sits on the "1" key. Pressing the key alone typed the
    // unshifted character for every uppercase letter and shifted symbol.
    if (XkbKeycodeToKeysym(display, code, 0, 0) == symbol) {
      shift = false;
    } else if (XkbKeycodeToKeysym(display, code, 0, 1) == symbol) {
      shift = true;
    } else {
      code = 0;  // Only on another group/level (AltGr, ...): use the scratch key.
    }
  }
  if (code != 0) {
    // Caps Lock inverts the level of letters (and only letters).
    KeySym lower = NoSymbol;
    KeySym upper = NoSymbol;
    XConvertCase(symbol, &lower, &upper);
    XkbStateRec state{};
    if (lower != upper && XkbGetState(display, XkbUseCoreKbd, &state) == Success &&
        (state.locked_mods & LockMask) != 0) {
      shift = !shift;
    }
  } else {
    code = static_cast<KeyCode>(EnsureScratchKeycodeFor(symbol_value));
    if (code == 0) return false;
  }
  const KeyCode shift_code = shift ? XKeysymToKeycode(display, XK_Shift_L) : 0;
  if (shift && shift_code == 0) return false;
  if (shift) XTestFakeKeyEvent(display, shift_code, True, 0);
  const bool typed = XTestFakeKeyEvent(display, code, True, 0) != 0 &&
                     XTestFakeKeyEvent(display, code, False, 0) != 0;
  if (shift) XTestFakeKeyEvent(display, shift_code, False, 0);
  XSync(display, False);
  return typed;
}

bool X11InputAdapter::EmitText(std::string_view text) {
  Display* display = Dpy(connection_);
  if (display == nullptr || !connection_->has_xtest()) return false;
  // Text is characters, not shortcuts. A modifier this adapter is holding --
  // e.g. the Control a Mac controller's Command maps to, still down while
  // Command+V pastes -- turned every typed letter into Control+letter. Lift
  // the held modifier keys for the burst and put them back afterwards, so
  // the ledger's view of what is held stays true.
  std::vector<KeyCode> suspended;
  if (XModifierKeymap* modifiers = XGetModifierMapping(display)) {
    const int total = 8 * modifiers->max_keypermod;
    for (const std::uint32_t held : held_keys_) {
      for (int i = 0; i < total; ++i) {
        if (modifiers->modifiermap[i] == static_cast<KeyCode>(held)) {
          XTestFakeKeyEvent(display, static_cast<KeyCode>(held), False, 0);
          suspended.push_back(static_cast<KeyCode>(held));
          break;
        }
      }
    }
    XFreeModifiermap(modifiers);
  }

  // Iterated by real UTF-8 CODEPOINT, not raw byte: every CJK character is
  // three bytes, and typing byte by byte dropped all of them.
  bool ok = true;
  std::size_t index = 0;
  while (index < text.size()) {
    std::size_t consumed = 1;
    std::uint32_t codepoint = DecodeUtf8Codepoint(text, index, &consumed);
    index += consumed;
    if (codepoint == '\r') {
      // One line break, whichever convention the pasted text used.
      if (index < text.size() && text[index] == '\n') ++index;
      codepoint = '\n';
    }
    KeySym symbol = NoSymbol;
    if (codepoint == '\n') {
      symbol = XK_Return;
    } else if (codepoint == '\t') {
      symbol = XK_Tab;
    } else if (codepoint < 0x20 || codepoint == 0x7F ||
               (codepoint >= 0x80 && codepoint < 0xA0)) {
      continue;  // Malformed (0) or another control character: nothing to type.
    } else {
      symbol = KeysymForCodepoint(codepoint);
    }
    if (!TapKeysym(static_cast<unsigned long>(symbol))) {
      ok = false;
      break;
    }
  }

  for (const KeyCode code : suspended) XTestFakeKeyEvent(display, code, True, 0);
  XSync(display, False);
  if (ok && on_activity_) on_activity_();
  return ok;
}

void X11InputAdapter::ReleaseAllEmittedState() noexcept {
  Display* display = Dpy(connection_);
  if (display == nullptr || !connection_->has_xtest()) {
    held_keys_.clear();
    held_buttons_.clear();
    return;
  }
  for (const std::uint32_t code : held_keys_) {
    XTestFakeKeyEvent(display, static_cast<KeyCode>(code), False, 0);
  }
  for (const std::uint32_t number : held_buttons_) {
    XTestFakeButtonEvent(display, number, False, 0);
  }
  XSync(display, False);
  held_keys_.clear();
  held_buttons_.clear();
}

std::vector<std::string> X11InputAdapter::LatchedModifierKeys() const {
  Display* display = Dpy(connection_);
  if (display == nullptr) return {};
  // XQueryKeymap is the X server's own per-keycode view of what is down right
  // now, so it names the exact side that is held -- a modifier state mask
  // (XkbGetState, XQueryPointer) cannot tell Control_L from Control_R.
  char keys[32] = {};
  XQueryKeymap(display, keys);
  // The keysym pairs, parallel to common::kLatchableModifiers.
  static const KeySym kSides[common::kLatchableModifierCount][2] = {
      {XK_Control_L, XK_Control_R},
      {XK_Shift_L, XK_Shift_R},
      {XK_Alt_L, XK_Alt_R},
      {XK_Super_L, XK_Super_R},
  };
  const auto held = [&](KeySym symbol) {
    const KeyCode code = XKeysymToKeycode(display, symbol);
    if (code == 0) return false;
    return (keys[code / 8] & (1 << (code % 8))) != 0;
  };
  return common::CollectLatchedModifiers(
      [&](const common::LatchableModifier&, std::size_t index) {
        const bool left = held(kSides[index][0]);
        const bool right = held(kSides[index][1]);
        return common::ModifierHeldSides{left || right, left, right};
      });
}

std::size_t X11InputAdapter::ReleaseLatchedModifiers() noexcept {
  Display* display = Dpy(connection_);
  if (display == nullptr || !connection_->has_xtest()) return 0;
  return common::ReleaseLatchedModifiers(
      LatchedModifierKeys(),
      [&](const std::string& key) {
        // held_keys_ carries keycodes; compare in that vocabulary so a key
        // this adapter is holding stays with ReleaseAllEmittedState, which
        // also keeps its bookkeeping straight.
        const KeySym symbol = KeySymForName(key);
        if (symbol == NoSymbol) return false;
        const KeyCode code = XKeysymToKeycode(display, symbol);
        return code != 0 && held_keys_.count(static_cast<std::uint32_t>(code)) > 0;
      },
      [&](const std::string& key) {
        const KeySym symbol = KeySymForName(key);
        if (symbol == NoSymbol) return false;
        const KeyCode code = XKeysymToKeycode(display, symbol);
        if (code == 0) return false;
        if (XTestFakeKeyEvent(display, code, False, 0) == 0) return false;
        XSync(display, False);
        return true;
      });
}

// ── X11ClipboardAdapter ────────────────────────────────────────────────────

X11ClipboardAdapter::X11ClipboardAdapter(std::shared_ptr<X11Connection> connection) noexcept
    : connection_(std::move(connection)) {}

X11ClipboardAdapter::~X11ClipboardAdapter() {
  Display* display = Dpy(connection_);
  if (display != nullptr) {
    if (request_window_ != 0) {
      XDestroyWindow(display, static_cast<Window>(request_window_));
    }
    for (const unsigned long retired : retired_request_windows_) {
      if (retired != 0) {
        XDestroyWindow(display, static_cast<Window>(retired));
      }
    }
    if (window_ != 0) {
      XDestroyWindow(display, static_cast<Window>(window_));
    }
    XFlush(display);
  }
}

ReadinessState X11ClipboardAdapter::ProbeReadiness() {
  Display* display = Dpy(connection_);
  if (display == nullptr || !connection_->has_xtest()) {
    return ReadinessState::kUnavailable;
  }
  return ProbeClipboardReadiness(connection_->MeasureFacts());
}

bool X11ClipboardAdapter::EnsureWindow() {
  Display* display = Dpy(connection_);
  if (display == nullptr) return false;
  if (window_ == 0) {
    window_ = XCreateSimpleWindow(display, DefaultRootWindow(display), 0, 0, 1, 1, 0, 0, 0);
  }
  return window_ != 0;
}

bool X11ClipboardAdapter::EnsureRequestWindow() {
  Display* display = Dpy(connection_);
  if (display == nullptr) return false;
  if (request_window_ == 0) {
    request_window_ =
        XCreateSimpleWindow(display, DefaultRootWindow(display), 0, 0, 1, 1, 0, 0, 0);
  }
  return request_window_ != 0;
}

void X11ClipboardAdapter::RetireRequestWindow() noexcept {
  Display* display = Dpy(connection_);
  if (display != nullptr && request_window_ != 0) {
    // Keep recently retired requestors alive until cleanup (bounded pool) so
    // a slow X11 owner replying late never triggers BadWindow on XSendEvent,
    // while moving request_window_ to a fresh Window isolates future reads.
    retired_request_windows_.push_back(request_window_);
    request_window_ = 0;
    while (retired_request_windows_.size() > 16) {
      const unsigned long oldest = retired_request_windows_.front();
      retired_request_windows_.erase(retired_request_windows_.begin());
      if (oldest != 0) {
        XDestroyWindow(display, static_cast<Window>(oldest));
      }
    }
    XFlush(display);
  }
}

namespace {

enum class FocusTargetKind {
  kTerminal,
  kNonTerminal,
  kUnknown,
};

bool IdentityMatchesTerminal(std::string_view class_name,
                             std::string_view instance_name) noexcept {
  // These WM_CLASS identifiers use Ctrl+Shift+C/V. Match the whole
  // identifier so similarly named GUI windows keep the regular shortcuts.
  for (std::string_view name : {"zutty", "sakura", "roxterm", "guake"}) {
    if (class_name == name || instance_name == name) return true;
  }

  auto contains = [](std::string_view haystack, std::string_view needle) {
    return haystack.find(needle) != std::string_view::npos;
  };
  static constexpr std::string_view kTerminals[] = {
      "xterm", "terminal", "konsole", "gnome-terminal", "xfce4-terminal",
      "mate-terminal", "lxterminal", "qterminal", "alacritty", "kitty",
      "wezterm", "foot", "urxvt", "rxvt", "tilix", "terminator", "ptyxis",
      "kgx", "ghostty"};
  for (std::string_view name : kTerminals) {
    if (contains(class_name, name) || contains(instance_name, name)) {
      return true;
    }
  }
  // Short name "st" (suckless terminal) must not match substrings inside words
  // such as "studio", "postman", or "steam".
  auto is_st_token = [](std::string_view value) {
    return value == "st" || value.rfind("st-", 0) == 0;
  };
  return is_st_token(class_name) || is_st_token(instance_name);
}

Window ResolveDeepestPointerWindow(Display* display, Window root) noexcept {
  Window query_window = root;
  Window deepest = None;
  for (int depth = 0; depth < 32; ++depth) {
    Window ret_root = None;
    Window child = None;
    int root_x = 0;
    int root_y = 0;
    int win_x = 0;
    int win_y = 0;
    unsigned int mask = 0;
    if (XQueryPointer(display, query_window, &ret_root, &child, &root_x, &root_y,
                      &win_x, &win_y, &mask) == False ||
        child == None || child == query_window) {
      break;
    }
    deepest = child;
    query_window = child;
  }
  return deepest;
}

FocusTargetKind ClassifyFocusedWindow(Display* display) noexcept {
  if (display == nullptr) return FocusTargetKind::kUnknown;
  Window current = None;
  int revert = RevertToParent;
  XGetInputFocus(display, &current, &revert);
  const Window root = DefaultRootWindow(display);
  if (current == PointerRoot || current == root) {
    current = ResolveDeepestPointerWindow(display, root);
  }
  if (current == None || current == PointerRoot || current == root) {
    return FocusTargetKind::kUnknown;
  }

  bool saw_identified_window = false;
  for (int depth = 0;
       depth < 32 && current != None && current != PointerRoot && current != root;
       ++depth) {
    XClassHint hint{};
    if (XGetClassHint(display, current, &hint) != 0) {
      std::string class_name = hint.res_class ? hint.res_class : "";
      std::string instance_name = hint.res_name ? hint.res_name : "";
      if (hint.res_name) XFree(hint.res_name);
      if (hint.res_class) XFree(hint.res_class);
      if (!class_name.empty() || !instance_name.empty()) {
        saw_identified_window = true;
        auto to_lower = [](std::string& value) {
          std::transform(value.begin(), value.end(), value.begin(),
                         [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
        };
        to_lower(class_name);
        to_lower(instance_name);
        if (IdentityMatchesTerminal(class_name, instance_name)) {
          return FocusTargetKind::kTerminal;
        }
      }
    }
    Window query_root = None;
    Window parent = None;
    Window* children = nullptr;
    unsigned int nchildren = 0;
    if (XQueryTree(display, current, &query_root, &parent, &children, &nchildren) == 0) {
      break;
    }
    if (children != nullptr) XFree(children);
    if (parent == None || parent == current || parent == query_root) {
      break;
    }
    current = parent;
  }
  return saw_identified_window ? FocusTargetKind::kNonTerminal
                               : FocusTargetKind::kUnknown;
}

bool InjectShortcut(Display* display, bool terminal, KeySym key) noexcept {
  if (display == nullptr) return false;
  const KeyCode control = XKeysymToKeycode(display, XK_Control_L);
  const KeyCode control_r = XKeysymToKeycode(display, XK_Control_R);
  const KeyCode shift = terminal ? XKeysymToKeycode(display, XK_Shift_L) : 0;
  const KeyCode shift_l = XKeysymToKeycode(display, XK_Shift_L);
  const KeyCode shift_r = XKeysymToKeycode(display, XK_Shift_R);
  const KeyCode target = XKeysymToKeycode(display, key);
  if (control == 0 || target == 0 || (terminal && shift == 0)) return false;

  char keymap[32] = {};
  XQueryKeymap(display, keymap);
  auto is_down = [&](KeyCode kc) noexcept {
    return kc != 0 && (keymap[kc / 8] & (1 << (kc % 8))) != 0;
  };

  const bool control_already_held = is_down(control) || is_down(control_r);
  const bool shift_already_held = is_down(shift_l) || is_down(shift_r);

  // Temporarily lift conflicting modifiers (e.g. Super/Alt, or Shift when
  // targeting a non-terminal) and restore them afterwards so we neither emit
  // broken combos nor leave externally held modifiers (like Control from Mac
  // Cmd) out of sync with X11InputAdapter::held_keys_.
  std::vector<KeyCode> restorable;
  auto maybe_temporarily_release = [&](KeySym sym) {
    const KeyCode kc = XKeysymToKeycode(display, sym);
    if (kc == 0 || !is_down(kc)) return;
    if (kc == control || kc == control_r) return;
    if (terminal && (kc == shift_l || kc == shift_r)) return;
    if (std::find(restorable.begin(), restorable.end(), kc) != restorable.end()) {
      return;
    }
    if (XTestFakeKeyEvent(display, kc, False, CurrentTime) != 0) {
      restorable.push_back(kc);
    }
  };
  for (KeySym sym : {XK_Alt_L, XK_Alt_R, XK_Super_L, XK_Super_R, XK_Meta_L, XK_Meta_R}) {
    maybe_temporarily_release(sym);
  }
  if (!terminal) {
    maybe_temporarily_release(XK_Shift_L);
    maybe_temporarily_release(XK_Shift_R);
  }

  std::vector<KeyCode> pressed;
  auto transition = [&](KeyCode keycode, bool down) {
    if (XTestFakeKeyEvent(display, keycode, down ? True : False, CurrentTime) == 0) {
      return false;
    }
    if (down) {
      pressed.push_back(keycode);
    } else if (!pressed.empty()) {
      pressed.pop_back();
    }
    return true;
  };

  bool ok = true;
  if (!control_already_held) ok = transition(control, true);
  if (ok && terminal && !shift_already_held) ok = transition(shift, true);
  if (ok) ok = transition(target, true);
  if (ok) ok = transition(target, false);
  if (ok && terminal && !shift_already_held) ok = transition(shift, false);
  if (ok && !control_already_held) ok = transition(control, false);
  while (!pressed.empty()) {
    XTestFakeKeyEvent(display, pressed.back(), False, CurrentTime);
    pressed.pop_back();
  }
  while (!restorable.empty()) {
    XTestFakeKeyEvent(display, restorable.back(), True, CurrentTime);
    restorable.pop_back();
  }
  XFlush(display);
  return ok;
}

bool IsValidUtf8(const unsigned char* bytes, unsigned long len) noexcept {
  unsigned long i = 0;
  while (i < len) {
    const unsigned char b = bytes[i];
    if (b < 0x80) {
      ++i;
      continue;
    }
    unsigned long extra = 0;
    std::uint32_t cp = 0;
    std::uint32_t min_cp = 0;
    if ((b & 0xE0) == 0xC0) {
      extra = 1;
      cp = b & 0x1F;
      min_cp = 0x80;
    } else if ((b & 0xF0) == 0xE0) {
      extra = 2;
      cp = b & 0x0F;
      min_cp = 0x800;
    } else if ((b & 0xF8) == 0xF0) {
      extra = 3;
      cp = b & 0x07;
      min_cp = 0x10000;
    } else {
      return false;
    }
    if (i + extra >= len) return false;
    for (unsigned long k = 1; k <= extra; ++k) {
      const unsigned char c = bytes[i + k];
      if ((c & 0xC0) != 0x80) return false;
      cp = (cp << 6) | (c & 0x3F);
    }
    if (cp < min_cp || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) {
      return false;
    }
    i += extra + 1;
  }
  return true;
}

}  // namespace

bool X11ClipboardAdapter::PasteText(std::string_view text) {
  if (text.empty() || text.size() > imcodes::rd::kMaxPasteTextBytes) return false;
  Display* display = Dpy(connection_);
  if (display == nullptr || !connection_->has_xtest() || !EnsureWindow()) return false;
  owned_text_.assign(text);
  const Atom clipboard = XInternAtom(display, "CLIPBOARD", False);
  XSetSelectionOwner(display, clipboard, static_cast<Window>(window_), CurrentTime);
  XSync(display, False);
  owns_clipboard_ =
      XGetSelectionOwner(display, clipboard) == static_cast<Window>(window_);
  if (!owns_clipboard_) return false;
  // Record our own owner so passive polling never echoes our PasteText write.
  last_observed_owner_ = window_;
  pending_clipboard_poll_retries_ = 0;
  clipboard_observer_initialized_ = true;

  const bool terminal =
      ClassifyFocusedWindow(display) == FocusTargetKind::kTerminal;
  return InjectShortcut(display, terminal, XK_v);
}

bool X11ClipboardAdapter::EnsureXFixesSelectionRegistered() {
  Display* display = Dpy(connection_);
  if (display == nullptr || !connection_->has_xfixes() || !EnsureWindow()) {
    return false;
  }
  if (!xfixes_selection_registered_) {
    const Atom clipboard = XInternAtom(display, "CLIPBOARD", False);
    XFixesSelectSelectionInput(display, static_cast<Window>(window_), clipboard,
                               XFixesSetSelectionOwnerNotifyMask);
    xfixes_selection_registered_ = true;
  }
  return true;
}

void X11ClipboardAdapter::ResetRemoteClipboardObserver() {
  Display* display = Dpy(connection_);
  if (display == nullptr || !EnsureWindow()) {
    clipboard_observer_initialized_ = false;
    pending_clipboard_poll_retries_ = 0;
    last_observed_owner_ = 0;
    return;
  }
  const Atom clipboard = XInternAtom(display, "CLIPBOARD", False);
  const bool has_xfixes = EnsureXFixesSelectionRegistered();
  XSync(display, False);
  if (has_xfixes) {
    const int notify_type =
        connection_->xfixes_event_base() + XFixesSelectionNotify;
    XEvent stale;
    while (XCheckTypedWindowEvent(display, static_cast<Window>(window_),
                                  notify_type, &stale)) {
    }
  }
  last_observed_owner_ =
      static_cast<unsigned long>(XGetSelectionOwner(display, clipboard));
  pending_clipboard_poll_retries_ = 0;
  clipboard_observer_initialized_ = true;
}

bool X11ClipboardAdapter::PollRemoteClipboardChange(std::string* text) {
  if (text == nullptr) return false;
  text->clear();
  Display* display = Dpy(connection_);
  if (display == nullptr || !EnsureWindow()) return false;
  if (!clipboard_observer_initialized_) {
    ResetRemoteClipboardObserver();
    return false;
  }

  const Atom clipboard = XInternAtom(display, "CLIPBOARD", False);
  const bool has_xfixes = EnsureXFixesSelectionRegistered();
  const Window self = static_cast<Window>(window_);
  const Window current_owner = XGetSelectionOwner(display, clipboard);

  bool external_change = false;
  if (has_xfixes) {
    const int notify_type =
        connection_->xfixes_event_base() + XFixesSelectionNotify;
    XEvent event{};
    while (XCheckTypedWindowEvent(display, self, notify_type, &event)) {
      const auto* sel_ev =
          reinterpret_cast<const XFixesSelectionNotifyEvent*>(&event);
      if (sel_ev->subtype == XFixesSetSelectionOwnerNotify &&
          sel_ev->selection == clipboard &&
          sel_ev->owner != None &&
          sel_ev->owner != self) {
        external_change = true;
      }
    }
  }
  if (current_owner == None || current_owner == self) {
    last_observed_owner_ = static_cast<unsigned long>(current_owner);
    pending_clipboard_poll_retries_ = 0;
    return false;
  }
  if (static_cast<unsigned long>(current_owner) != last_observed_owner_) {
    external_change = true;
  }
  last_observed_owner_ = static_cast<unsigned long>(current_owner);
  if (external_change) {
    pending_clipboard_poll_retries_ = 0;
  } else if (pending_clipboard_poll_retries_ > 0) {
    external_change = true;
  }
  if (!external_change) return false;

  std::string candidate;
  const ReadSelectionStatus status = ReadSelection(
      "CLIPBOARD", &candidate,
      std::chrono::steady_clock::now() + std::chrono::milliseconds(100));
  if (status == ReadSelectionStatus::kTimedOut &&
      pending_clipboard_poll_retries_ < 3) {
    ++pending_clipboard_poll_retries_;
    return false;
  }
  pending_clipboard_poll_retries_ = 0;
  if (status != ReadSelectionStatus::kOk || candidate.empty() ||
      candidate.size() > imcodes::rd::kMaxClipboardTextBytes ||
      !IsValidUtf8(reinterpret_cast<const unsigned char*>(candidate.data()),
                   static_cast<unsigned long>(candidate.size()))) {
    return false;
  }
  *text = std::move(candidate);
  return true;
}

void X11ClipboardAdapter::PumpSelectionRequests(int max_events) {
  Display* display = Dpy(connection_);
  if (display == nullptr || window_ == 0) return;
  const Atom utf8 = XInternAtom(display, "UTF8_STRING", False);
  const Atom targets = XInternAtom(display, "TARGETS", False);

  for (int i = 0; i < max_events; ++i) {
    XEvent event;
    // The Display is shared with capture, input, and disclosure.  Filter by
    // event type instead of draining the global queue: XNextEvent/XPending
    // would consume events owned by those adapters and can strand a second
    // selection request behind an unrelated event.
    if (!XCheckTypedEvent(display, SelectionRequest, &event)) break;
    const XSelectionRequestEvent& request = event.xselectionrequest;

    XSelectionEvent response{};
    response.type = SelectionNotify;
    response.display = request.display;
    response.requestor = request.requestor;
    response.selection = request.selection;
    response.target = request.target;
    response.time = request.time;
    response.property = None;

    if (request.target == utf8 || request.target == XA_STRING) {
      XChangeProperty(display, request.requestor, request.property, request.target,
                      8, PropModeReplace,
                      reinterpret_cast<const unsigned char*>(owned_text_.data()),
                      static_cast<int>(owned_text_.size()));
      response.property = request.property;
    } else if (request.target == targets) {
      const Atom offered[] = {targets, utf8, XA_STRING};
      XChangeProperty(display, request.requestor, request.property, XA_ATOM, 32,
                      PropModeReplace,
                      reinterpret_cast<const unsigned char*>(offered),
                      static_cast<int>(sizeof(offered) / sizeof(offered[0])));
      response.property = request.property;
    }
    XSendEvent(display, request.requestor, False, 0,
               reinterpret_cast<XEvent*>(&response));
    XFlush(display);
  }
}

X11ClipboardAdapter::ReadSelectionStatus X11ClipboardAdapter::ReadSelection(
    const char* selection_name,
    std::string* text,
    std::chrono::steady_clock::time_point deadline) {
  if (text == nullptr) return ReadSelectionStatus::kUnavailable;
  text->clear();
  Display* display = Dpy(connection_);
  if (display == nullptr || !EnsureWindow()) {
    return ReadSelectionStatus::kUnavailable;
  }
  const Atom selection = XInternAtom(display, selection_name, False);
  const Window owner = XGetSelectionOwner(display, selection);
  if (owner == None) return ReadSelectionStatus::kUnavailable;
  if (owner == static_cast<Window>(window_)) {
    const Atom clipboard = XInternAtom(display, "CLIPBOARD", False);
    if (selection == clipboard && owns_clipboard_) {
      if (owned_text_.size() > imcodes::rd::kMaxClipboardTextBytes) {
        return ReadSelectionStatus::kRejected;
      }
      if (!owned_text_.empty()) {
        text->assign(owned_text_);
        return ReadSelectionStatus::kOk;
      }
    }
    return ReadSelectionStatus::kUnavailable;
  }
  if (!EnsureRequestWindow()) {
    return ReadSelectionStatus::kUnavailable;
  }
  const Window req_window = static_cast<Window>(request_window_);

  const Atom utf8 = XInternAtom(display, "UTF8_STRING", False);
  const Atom mime_utf8 = XInternAtom(display, "text/plain;charset=utf-8", False);
  const Atom mime_plain = XInternAtom(display, "text/plain", False);
  const Atom incr = XInternAtom(display, "INCR", False);
  const Atom property = XInternAtom(display, "IMCODES_SELECTION", False);
  const long max_words =
      static_cast<long>((imcodes::rd::kMaxClipboardTextBytes / 4) + 1);

  // Prefer UTF-8 targets first, then plain MIME/Latin-1 fallbacks.
  for (const Atom target :
       {utf8, mime_utf8, mime_plain, static_cast<Atom>(XA_STRING)}) {
    if (std::chrono::steady_clock::now() >= deadline) {
      return ReadSelectionStatus::kTimedOut;
    }
    XEvent stale;
    while (XCheckTypedWindowEvent(display, req_window, SelectionNotify, &stale)) {
    }
    XDeleteProperty(display, req_window, property);

    XConvertSelection(display, selection, target, property, req_window, CurrentTime);
    XFlush(display);
    // Take only matching SelectionNotify events for this dedicated requestor
    // window. If an owner times out, RetireRequestWindow() retires
    // req_window so a late SelectionNotify can never match a subsequent read.
    XEvent event{};
    bool answered = false;
    while (true) {
      while (XCheckTypedWindowEvent(display, req_window, SelectionNotify, &event)) {
        if (event.xselection.selection == selection &&
            event.xselection.target == target &&
            (event.xselection.property == property ||
             event.xselection.property == None)) {
          answered = true;
          break;
        }
      }
      if (answered) break;
      if (std::chrono::steady_clock::now() >= deadline) {
        RetireRequestWindow();
        return ReadSelectionStatus::kTimedOut;
      }
      struct timespec pause{0, 2'000'000};
      nanosleep(&pause, nullptr);
    }
    if (event.xselection.property == None) continue;  // Refused this target.

    Atom actual_type = None;
    int actual_format = 0;
    unsigned long items = 0;
    unsigned long bytes_after = 0;
    unsigned char* data = nullptr;
    if (XGetWindowProperty(display, req_window, property, 0, max_words, True,
                           AnyPropertyType, &actual_type, &actual_format, &items,
                           &bytes_after, &data) != Success) {
      continue;
    }
    const std::size_t element_bytes =
        (actual_format == 8 || actual_format == 16 || actual_format == 32)
            ? static_cast<std::size_t>(actual_format / 8)
            : 1;
    const bool exceeds_max_bytes =
        items > (imcodes::rd::kMaxClipboardTextBytes / element_bytes);
    if (actual_type == incr || bytes_after > 0 || exceeds_max_bytes) {
      if (data != nullptr) XFree(data);
      return ReadSelectionStatus::kRejected;
    }
    if (data == nullptr || actual_format != 8 || items == 0) {
      if (data != nullptr) XFree(data);
      continue;
    }

    const bool treat_as_utf8 =
        target == utf8 || target == mime_utf8 ||
        actual_type == utf8 || actual_type == mime_utf8 ||
        (target == mime_plain && IsValidUtf8(data, items));
    if (treat_as_utf8) {
      text->assign(reinterpret_cast<const char*>(data), items);
    } else {
      // Latin-1 STRING: every byte is its own codepoint.
      text->clear();
      for (unsigned long i = 0; i < items; ++i) {
        const unsigned char byte = data[i];
        if (byte < 0x80) {
          text->push_back(static_cast<char>(byte));
        } else {
          text->push_back(static_cast<char>(0xC0 | (byte >> 6)));
          text->push_back(static_cast<char>(0x80 | (byte & 0x3F)));
        }
      }
    }
    XFree(data);
    if (text->size() > imcodes::rd::kMaxClipboardTextBytes) {
      text->clear();
      return ReadSelectionStatus::kRejected;
    }
    return ReadSelectionStatus::kOk;
  }
  return ReadSelectionStatus::kUnavailable;
}

bool X11ClipboardAdapter::CopySelection(std::string* text) {
  if (text == nullptr) return false;
  text->clear();
  Display* display = Dpy(connection_);
  if (display == nullptr) return false;

  const auto copy_deadline =
      std::chrono::steady_clock::now() + std::chrono::milliseconds(420);
  const Atom clipboard = XInternAtom(display, "CLIPBOARD", False);
  const Window window = EnsureWindow() ? static_cast<Window>(window_) : None;

  Window clipboard_checked_owner = None;
  std::string clipboard_candidate;
  ReadSelectionStatus clipboard_candidate_status = ReadSelectionStatus::kUnavailable;

  // Prepare XFixes monitoring and read any pre-shortcut CLIPBOARD baseline
  // BEFORE classifying focus, so a focus transition occurring during the
  // baseline SelectionRequest round-trip cannot cause bare Ctrl+C to land on a
  // newly focused terminal.
  if (connection_->has_xtest() && window != None) {
    const bool has_xfixes = connection_->has_xfixes();
    const int xfixes_notify_type =
        has_xfixes ? connection_->xfixes_event_base() + XFixesSelectionNotify : 0;
    if (has_xfixes && !xfixes_selection_registered_) {
      XFixesSelectSelectionInput(display, window, clipboard,
                                 XFixesSetSelectionOwnerNotifyMask);
      xfixes_selection_registered_ = true;
    }

    std::string previous_clipboard;
    ReadSelectionStatus baseline_status = ReadSelectionStatus::kUnavailable;
    const Window before_owner = XGetSelectionOwner(display, clipboard);
    if (owns_clipboard_ && before_owner == window) {
      previous_clipboard = owned_text_;
      baseline_status = ReadSelectionStatus::kOk;
    } else if (before_owner != None) {
      const auto baseline_deadline = std::min(
          copy_deadline,
          std::chrono::steady_clock::now() + std::chrono::milliseconds(60));
      baseline_status =
          ReadSelection("CLIPBOARD", &previous_clipboard, baseline_deadline);
    }

    if (has_xfixes) {
      XSync(display, False);
      XEvent stale;
      while (XCheckTypedWindowEvent(display, window, xfixes_notify_type, &stale)) {
      }
    } else {
      XSync(display, False);
    }

    // Re-classify focus right before injecting the shortcut. If the target
    // cannot be reliably identified (e.g. PointerRoot / bare root), skip key
    // injection and fall back directly to PRIMARY / CLIPBOARD.
    const FocusTargetKind focus_kind = ClassifyFocusedWindow(display);
    if (focus_kind != FocusTargetKind::kUnknown &&
        InjectShortcut(display, focus_kind == FocusTargetKind::kTerminal, XK_c)) {
      bool saw_clipboard_update = false;
      const auto shortcut_deadline = std::min(
          copy_deadline,
          std::chrono::steady_clock::now() + std::chrono::milliseconds(160));
      while (true) {
        if (has_xfixes) {
          XEvent event{};
          while (XCheckTypedWindowEvent(display, window, xfixes_notify_type, &event)) {
            const auto* sel_ev =
                reinterpret_cast<const XFixesSelectionNotifyEvent*>(&event);
            if (sel_ev->subtype == XFixesSetSelectionOwnerNotify &&
                sel_ev->selection == clipboard &&
                sel_ev->owner != None &&
                sel_ev->owner != window) {
              saw_clipboard_update = true;
              break;
            }
          }
          if (saw_clipboard_update) break;
        }
        if (std::chrono::steady_clock::now() >= shortcut_deadline) {
          break;
        }
        struct timespec pause{0, 5'000'000};
        nanosleep(&pause, nullptr);
      }

      if (saw_clipboard_update) {
        owns_clipboard_ = false;
        // A confirmed CLIPBOARD owner update happened in response to our copy
        // shortcut: finish from this selection using the remaining budget so a
        // >140ms reply still returns valid text and INCR/oversized/empty/timeout
        // never falls back to a stale PRIMARY selection.
        const ReadSelectionStatus status =
            ReadSelection("CLIPBOARD", text, copy_deadline);
        if (status == ReadSelectionStatus::kOk && !text->empty()) {
          return true;
        }
        text->clear();
        return false;
      } else {
        const Window after_owner = XGetSelectionOwner(display, clipboard);
        if (after_owner != None && after_owner != window) {
          if (after_owner != before_owner) {
            owns_clipboard_ = false;
            const ReadSelectionStatus status =
                ReadSelection("CLIPBOARD", text, copy_deadline);
            if (status == ReadSelectionStatus::kOk && !text->empty()) {
              return true;
            }
            text->clear();
            return false;
          }
          const auto post_deadline = std::min(
              copy_deadline,
              std::chrono::steady_clock::now() + std::chrono::milliseconds(80));
          clipboard_checked_owner = after_owner;
          clipboard_candidate_status =
              ReadSelection("CLIPBOARD", &clipboard_candidate, post_deadline);
          if (clipboard_candidate_status == ReadSelectionStatus::kRejected &&
              baseline_status == ReadSelectionStatus::kOk) {
            owns_clipboard_ = false;
            text->clear();
            return false;
          }
          if (clipboard_candidate_status == ReadSelectionStatus::kOk &&
              !clipboard_candidate.empty() &&
              baseline_status == ReadSelectionStatus::kOk &&
              clipboard_candidate != previous_clipboard) {
            owns_clipboard_ = false;
            *text = std::move(clipboard_candidate);
            return true;
          }
        }
      }
    }
  }

  // Fallback when no app updated CLIPBOARD. Reserve time for the final
  // CLIPBOARD conversion when CLIPBOARD has an external owner without an
  // already-conclusive cached result (timeouts remain retryable).
  const Window fallback_owner_before_primary =
      XGetSelectionOwner(display, clipboard);
  const bool need_clipboard_fallback_read =
      fallback_owner_before_primary != None &&
      fallback_owner_before_primary != window &&
      !(clipboard_checked_owner == fallback_owner_before_primary &&
        clipboard_candidate_status != ReadSelectionStatus::kTimedOut);

  const auto primary_start = std::chrono::steady_clock::now();
  auto primary_deadline = copy_deadline;
  if (need_clipboard_fallback_read && primary_start < copy_deadline) {
    const auto remaining = copy_deadline - primary_start;
    const auto reserve = std::min(
        remaining / 2,
        std::chrono::duration_cast<std::chrono::steady_clock::duration>(
            std::chrono::milliseconds(100)));
    const auto max_primary =
        std::chrono::duration_cast<std::chrono::steady_clock::duration>(
            std::chrono::milliseconds(180));
    primary_deadline =
        primary_start + std::min(remaining - reserve, max_primary);
  }

  const ReadSelectionStatus primary_status =
      ReadSelection("PRIMARY", text, primary_deadline);
  if (primary_status == ReadSelectionStatus::kOk && !text->empty()) return true;
  if (primary_status == ReadSelectionStatus::kRejected) {
    text->clear();
    return false;
  }
  text->clear();

  const Window fallback_owner = XGetSelectionOwner(display, clipboard);
  if (owns_clipboard_) {
    if (window != None && fallback_owner == window) {
      if (owned_text_.size() > imcodes::rd::kMaxClipboardTextBytes) {
        return false;
      }
      if (!owned_text_.empty()) {
        text->assign(owned_text_);
        return true;
      }
      return false;
    }
    owns_clipboard_ = false;
  }
  if (fallback_owner == None || fallback_owner == window) {
    return false;
  }
  if (clipboard_checked_owner == fallback_owner &&
      clipboard_candidate_status != ReadSelectionStatus::kTimedOut) {
    if (clipboard_candidate_status == ReadSelectionStatus::kOk &&
        !clipboard_candidate.empty()) {
      *text = std::move(clipboard_candidate);
      return true;
    }
    return false;
  }
  if (ReadSelection("CLIPBOARD", text, copy_deadline) ==
          ReadSelectionStatus::kOk &&
      !text->empty()) {
    return true;
  }
  text->clear();
  return false;
}

// ── X11DisplayAdapter ──────────────────────────────────────────────────────

X11DisplayAdapter::X11DisplayAdapter(std::shared_ptr<X11Connection> connection) noexcept
    : connection_(std::move(connection)) {}

X11DisplayAdapter::~X11DisplayAdapter() = default;

ReadinessState X11DisplayAdapter::ProbeReadiness() {
  Display* display = Dpy(connection_);
  if (display == nullptr) return ReadinessState::kUnavailable;
  return ProbeDisplayReadiness(connection_->MeasureFacts());
}

std::optional<DesktopTopology> X11DisplayAdapter::EnumerateTopology() {
  Display* display = Dpy(connection_);
  if (display == nullptr || !connection_->has_randr()) return std::nullopt;

  Window root = DefaultRootWindow(display);
  XRRScreenResources* resources = XRRGetScreenResources(display, root);
  if (resources == nullptr) return std::nullopt;

  DesktopTopology topology;
  topology.generation = generation_;
  topology.revision = ++revision_;
  for (int i = 0; i < resources->ncrtc; ++i) {
    XRRCrtcInfo* crtc = XRRGetCrtcInfo(display, resources, resources->crtcs[i]);
    if (crtc == nullptr) continue;
    if (crtc->width > 0 && crtc->height > 0) {
      DisplayTopology entry;
      entry.display_id = std::to_string(static_cast<unsigned long>(resources->crtcs[i]));
      entry.generation = generation_;
      entry.encoded_pixels = PixelSize{crtc->width, crtc->height};
      entry.logical_input_bounds = common::LogicalRect{
          static_cast<double>(crtc->x), static_cast<double>(crtc->y),
          static_cast<double>(crtc->width), static_cast<double>(crtc->height)};
      entry.scale = 1.0;
      entry.rotation = common::DisplayRotation::k0;
      // X11 mode and scale changes are not implemented in this slice, so the
      // capability is advertised false rather than accepted and ignored.
      entry.operations.selectable = true;
      entry.operations.set_mode = false;
      entry.operations.set_scale = false;
      topology.displays.push_back(std::move(entry));
    }
    XRRFreeCrtcInfo(crtc);
  }
  XRRFreeScreenResources(resources);
  if (topology.displays.empty()) return std::nullopt;
  return topology;
}

bool X11DisplayAdapter::SelectDisplay(std::string_view display_id) {
  const auto topology = EnumerateTopology();
  if (!topology.has_value()) return false;
  const std::string wanted(display_id);
  if (topology->FindDisplay(wanted) == nullptr) return false;
  selected_display_ = wanted;
  return true;
}

bool X11DisplayAdapter::SetMode(std::string_view, PixelSize) {
  // Not implemented in this slice; EnumerateTopology advertises set_mode=false.
  return false;
}

bool X11DisplayAdapter::SetScale(std::string_view, double) {
  // Not implemented in this slice; EnumerateTopology advertises set_scale=false.
  return false;
}

// ── X11DisclosureAdapter ────────────────────────────────────────────────────

namespace {
constexpr int kDisclosureExpandedWidth = 320;
constexpr int kDisclosureExpandedHeight = 84;
constexpr int kDisclosureCollapsedHeight =
    common::kLocalIndicatorCollapsedHeight;
constexpr int kDisclosureMargin = 14;
constexpr int kDisclosureTuckedRadius = 4;
constexpr int kDisclosureCollapsedRadius = 12;
constexpr int kDisclosureExpandedRadius = 16;
constexpr int kDisclosureLogoSize = 20;
constexpr std::uint8_t kSurfaceR = 5;
constexpr std::uint8_t kSurfaceG = 16;
constexpr std::uint8_t kSurfaceB = 29;

struct DisclosureRgb {
  std::uint8_t r;
  std::uint8_t g;
  std::uint8_t b;
};

struct DisclosurePalette {
  DisclosureRgb surface;
  DisclosureRgb border;
  DisclosureRgb title;
  DisclosureRgb detail;
  DisclosureRgb collapse_fill;
  DisclosureRgb collapse_border;
  DisclosureRgb collapse_arrow;
};

DisclosurePalette CurrentDisclosurePalette(bool paused, std::uint32_t viewers,
                                           std::uint32_t controllers) noexcept {
  const DisclosureRgb border = paused
      ? DisclosureRgb{129, 139, 151}
      : controllers > 0
      ? DisclosureRgb{244, 80, 112}
      : viewers > 0 ? DisclosureRgb{242, 169, 59}
                    : DisclosureRgb{50, 196, 255};
  return DisclosurePalette{
      DisclosureRgb{kSurfaceR, kSurfaceG, kSurfaceB},
      border,
      DisclosureRgb{227, 247, 255},
      DisclosureRgb{137, 177, 205},
      DisclosureRgb{10, 35, 55},
      DisclosureRgb{43, 111, 149},
      DisclosureRgb{119, 213, 255},
  };
}

unsigned long PackMaskChannel(unsigned long mask, std::uint8_t val) noexcept {
  if (mask == 0) return 0;
  int shift = 0;
  while (((mask >> shift) & 1UL) == 0 && shift < 32) ++shift;
  const unsigned long max_val = mask >> shift;
  const unsigned long scaled =
      (static_cast<unsigned long>(val) * max_val + 127UL) / 255UL;
  return (scaled << shift) & mask;
}

unsigned long ResolveX11ColorPixel(Display* display, int screen,
                                   DisclosureRgb rgb) noexcept {
  Visual* visual = DefaultVisual(display, screen);
  if (visual != nullptr && visual->c_class == TrueColor &&
      visual->red_mask != 0 && visual->green_mask != 0 &&
      visual->blue_mask != 0) {
    unsigned long pixel = PackMaskChannel(visual->red_mask, rgb.r) |
                          PackMaskChannel(visual->green_mask, rgb.g) |
                          PackMaskChannel(visual->blue_mask, rgb.b);
    if (DefaultDepth(display, screen) == 32) {
      const unsigned long rgb_masks =
          visual->red_mask | visual->green_mask | visual->blue_mask;
      pixel |= (~rgb_masks) & 0xFFFFFFFFUL;
    }
    return pixel;
  }
  XColor color{};
  color.red = static_cast<unsigned short>(rgb.r) * 257U;
  color.green = static_cast<unsigned short>(rgb.g) * 257U;
  color.blue = static_cast<unsigned short>(rgb.b) * 257U;
  color.flags = DoRed | DoGreen | DoBlue;
  if (XAllocColor(display, DefaultColormap(display, screen), &color) != 0) {
    return color.pixel;
  }
  return (rgb.r > 128 || rgb.g > 128 || rgb.b > 128)
      ? WhitePixel(display, screen)
      : BlackPixel(display, screen);
}

const imcodes::rd::brand::LogoBitmap* SelectX11LogoBitmap(int wanted) noexcept {
  const imcodes::rd::brand::LogoBitmap* best = nullptr;
  for (int i = 0; i < imcodes::rd::brand::kLogoBitmapCount; ++i) {
    const auto& candidate = imcodes::rd::brand::kLogoBitmaps[i];
    if (candidate.size >= wanted && (!best || candidate.size < best->size)) {
      best = &candidate;
    }
  }
  if (best != nullptr) return best;
  for (int i = 0; i < imcodes::rd::brand::kLogoBitmapCount; ++i) {
    if (best == nullptr ||
        imcodes::rd::brand::kLogoBitmaps[i].size > best->size) {
      best = &imcodes::rd::brand::kLogoBitmaps[i];
    }
  }
  return best;
}

bool DrawX11BrandLogo(Display* display, int screen, Window window, GC gc,
                      int x, int y, int wanted_size) noexcept {
  Visual* visual = DefaultVisual(display, screen);
  const int depth = DefaultDepth(display, screen);
  if (visual == nullptr || visual->c_class != TrueColor ||
      (depth != 24 && depth != 32) || visual->red_mask == 0 ||
      visual->green_mask == 0 || visual->blue_mask == 0) {
    return false;
  }
  const auto* bitmap = SelectX11LogoBitmap(wanted_size);
  if (bitmap == nullptr || bitmap->premultiplied_bgra == nullptr ||
      bitmap->size <= 0) {
    return false;
  }
  const int size = bitmap->size;
  XImage* img = XCreateImage(
      display, visual, static_cast<unsigned int>(depth), ZPixmap, 0, nullptr,
      static_cast<unsigned int>(size), static_cast<unsigned int>(size), 32, 0);
  if (img == nullptr || img->bytes_per_line <= 0) {
    if (img != nullptr) XDestroyImage(img);
    return false;
  }
  img->data = static_cast<char*>(std::calloc(
      static_cast<std::size_t>(img->bytes_per_line),
      static_cast<std::size_t>(size)));
  if (img->data == nullptr) {
    XDestroyImage(img);
    return false;
  }
  const unsigned long rgb_masks =
      visual->red_mask | visual->green_mask | visual->blue_mask;
  const unsigned long alpha_fill =
      (depth == 32) ? ((~rgb_masks) & 0xFFFFFFFFUL) : 0UL;
  for (int py = 0; py < size; ++py) {
    for (int px = 0; px < size; ++px) {
      const std::size_t off =
          (static_cast<std::size_t>(py) * static_cast<std::size_t>(size) +
           static_cast<std::size_t>(px)) *
          4U;
      const int pb = bitmap->premultiplied_bgra[off + 0];
      const int pg = bitmap->premultiplied_bgra[off + 1];
      const int pr = bitmap->premultiplied_bgra[off + 2];
      const int a = bitmap->premultiplied_bgra[off + 3];
      const int inv_a = 255 - a;
      const std::uint8_t out_r = static_cast<std::uint8_t>(
          std::min(255, pr + (kSurfaceR * inv_a + 127) / 255));
      const std::uint8_t out_g = static_cast<std::uint8_t>(
          std::min(255, pg + (kSurfaceG * inv_a + 127) / 255));
      const std::uint8_t out_b = static_cast<std::uint8_t>(
          std::min(255, pb + (kSurfaceB * inv_a + 127) / 255));
      const unsigned long pixel = PackMaskChannel(visual->red_mask, out_r) |
                                  PackMaskChannel(visual->green_mask, out_g) |
                                  PackMaskChannel(visual->blue_mask, out_b) |
                                  alpha_fill;
      XPutPixel(img, px, py, pixel);
    }
  }
  XPutImage(display, window, gc, img, 0, 0, x, y,
            static_cast<unsigned int>(size), static_cast<unsigned int>(size));
  XDestroyImage(img);
  return true;
}

void FillRoundedRect(Display* display, Drawable drawable, GC gc, int x, int y,
                     int width, int height, int radius) noexcept {
  if (width <= 0 || height <= 0) return;
  const int r = std::max(0, std::min(radius, std::min(width, height) / 2));
  if (r == 0) {
    XFillRectangle(display, drawable, gc, x, y,
                   static_cast<unsigned int>(width),
                   static_cast<unsigned int>(height));
    return;
  }
  const int d = r * 2;
  XFillArc(display, drawable, gc, x, y, static_cast<unsigned int>(d),
           static_cast<unsigned int>(d), 90 * 64, 90 * 64);
  XFillArc(display, drawable, gc, x + width - d, y,
           static_cast<unsigned int>(d), static_cast<unsigned int>(d), 0,
           90 * 64);
  XFillArc(display, drawable, gc, x, y + height - d,
           static_cast<unsigned int>(d), static_cast<unsigned int>(d),
           180 * 64, 90 * 64);
  XFillArc(display, drawable, gc, x + width - d, y + height - d,
           static_cast<unsigned int>(d), static_cast<unsigned int>(d),
           270 * 64, 90 * 64);
  if (width > d) {
    XFillRectangle(display, drawable, gc, x + r, y,
                   static_cast<unsigned int>(width - d),
                   static_cast<unsigned int>(height));
  }
  if (height > d) {
    XFillRectangle(display, drawable, gc, x, y + r,
                   static_cast<unsigned int>(width),
                   static_cast<unsigned int>(height - d));
  }
}

X11Rect ResolveDisclosureWorkArea(Display* display, int screen) noexcept {
  const Window root = RootWindow(display, screen);
  int screen_w = std::max(1, DisplayWidth(display, screen));
  int screen_h = std::max(1, DisplayHeight(display, screen));
  XWindowAttributes root_attrs{};
  if (XGetWindowAttributes(display, root, &root_attrs) != 0 &&
      root_attrs.width > 0 && root_attrs.height > 0) {
    // Query live server-side root dimensions rather than DisplayWidth/Height,
    // which stays cached at initial connection size when root events are not
    // drained by this shared Display connection.
    screen_w = root_attrs.width;
    screen_h = root_attrs.height;
  }
  const Atom workarea_atom = XInternAtom(display, "_NET_WORKAREA", True);
  if (workarea_atom == None) return X11Rect{0, 0, screen_w, screen_h};

  unsigned long desktop_idx = 0;
  bool has_desktop = false;
  const Atom current_desktop_atom =
      XInternAtom(display, "_NET_CURRENT_DESKTOP", True);
  if (current_desktop_atom != None) {
    Atom actual_type = None;
    int actual_format = 0;
    unsigned long nitems = 0;
    unsigned long bytes_after = 0;
    unsigned char* data = nullptr;
    if (XGetWindowProperty(display, root, current_desktop_atom, 0, 1, False,
                           XA_CARDINAL, &actual_type, &actual_format,
                           &nitems, &bytes_after, &data) == Success &&
        data != nullptr) {
      if (actual_type == XA_CARDINAL && actual_format == 32 && nitems >= 1) {
        desktop_idx = *reinterpret_cast<const unsigned long*>(data);
        has_desktop = true;
      }
      XFree(data);
    }
  }

  Atom actual_type = None;
  int actual_format = 0;
  unsigned long nitems = 0;
  unsigned long bytes_after = 0;
  unsigned char* data = nullptr;
  X11Rect result{0, 0, screen_w, screen_h};
  // Bounded up to 4096 CARDINALs (1024 desktops); reject truncated or
  // non-quad-aligned properties inside ParseNetWorkarea.
  if (XGetWindowProperty(display, root, workarea_atom, 0, 4096, False,
                         XA_CARDINAL, &actual_type, &actual_format,
                         &nitems, &bytes_after, &data) == Success &&
      data != nullptr) {
    if (actual_type == XA_CARDINAL && actual_format == 32 &&
        bytes_after == 0 && nitems >= 4 && (nitems % 4) == 0) {
      result = ParseNetWorkarea(
          reinterpret_cast<const unsigned long*>(data), nitems,
          desktop_idx, has_desktop, screen_w, screen_h);
    }
    XFree(data);
  }
  return result;
}
}  // namespace

X11Rect ParseNetWorkarea(const unsigned long* items,
                         unsigned long item_count,
                         unsigned long desktop_index,
                         bool has_desktop_index,
                         int screen_width,
                         int screen_height) noexcept {
  const int safe_sw = std::max(1, screen_width);
  const int safe_sh = std::max(1, screen_height);
  const X11Rect fallback{0, 0, safe_sw, safe_sh};
  if (items == nullptr || item_count < 4 || (item_count % 4) != 0) {
    return fallback;
  }
  unsigned long base = 0;
  if (has_desktop_index) {
    if (desktop_index < item_count / 4) {
      base = desktop_index * 4;
    } else if (item_count != 4) {
      return fallback;
    }
  }
  const unsigned long raw_x = items[base + 0];
  const unsigned long raw_y = items[base + 1];
  const unsigned long raw_w = items[base + 2];
  const unsigned long raw_h = items[base + 3];
  if (raw_x >= static_cast<unsigned long>(safe_sw) ||
      raw_y >= static_cast<unsigned long>(safe_sh) ||
      raw_w == 0 || raw_h == 0 ||
      raw_w > static_cast<unsigned long>(safe_sw) ||
      raw_h > static_cast<unsigned long>(safe_sh)) {
    return fallback;
  }
  const int wx = static_cast<int>(raw_x);
  const int wy = static_cast<int>(raw_y);
  const int ww = std::min(static_cast<int>(raw_w), safe_sw - wx);
  const int wh = std::min(static_cast<int>(raw_h), safe_sh - wy);
  if (ww < common::kLocalIndicatorIdleWidth ||
      wh < common::kLocalIndicatorCollapsedHeight) {
    return fallback;
  }
  return X11Rect{wx, wy, ww, wh};
}

X11Rect ComputeDisclosureGeometry(int desired_width, int desired_height,
                                  int work_x, int work_y,
                                  int work_width, int work_height,
                                  int margin) noexcept {
  const int safe_ww = std::max(1, work_width);
  const int safe_wh = std::max(1, work_height);
  const int safe_margin = std::max(0, margin);
  const int clamped_w = std::max(1, std::min(desired_width, safe_ww));
  const int clamped_h = std::max(1, std::min(desired_height, safe_wh));
  const int x =
      std::max(work_x, work_x + safe_ww - clamped_w - safe_margin);
  const int y =
      std::max(work_y, work_y + safe_wh - clamped_h - safe_margin);
  return X11Rect{x, y, clamped_w, clamped_h};
}

X11Rect ComputeDisclosureCollapseButtonRect(int width, int height) noexcept {
  const int safe_w = std::max(1, width);
  const int safe_h = std::max(1, height);
  const int btn_w = std::min(26, std::max(1, safe_w - 8));
  const int btn_h = std::min(24, std::max(1, safe_h - 8));
  const int btn_x = std::max(0, safe_w - btn_w - 14);
  const int btn_y = std::min(14, std::max(0, safe_h - btn_h));
  return X11Rect{btn_x, btn_y, btn_w, btn_h};
}

X11Rect ComputeDisclosureCollapseHitRect(int width, int height) noexcept {
  const X11Rect btn = ComputeDisclosureCollapseButtonRect(width, height);
  constexpr int kHitPad = 4;
  const int x0 = std::max(0, btn.x - kHitPad);
  const int y0 = std::max(0, btn.y - kHitPad);
  const int x1 = std::min(std::max(1, width), btn.x + btn.width + kHitPad);
  const int y1 = std::min(std::max(1, height), btn.y + btn.height + kHitPad);
  return X11Rect{x0, y0, std::max(0, x1 - x0), std::max(0, y1 - y0)};
}

X11Rect ComputeDisclosureTuckButtonRect(int width, int height) noexcept {
  const X11Rect collapse = ComputeDisclosureCollapseButtonRect(width, height);
  const int btn_w = std::min(26, std::max(1, collapse.x - 8));
  const int btn_x = std::max(0, collapse.x - btn_w - 8);
  return X11Rect{btn_x, collapse.y, btn_w, collapse.height};
}

X11Rect ComputeDisclosureTuckHitRect(int width, int height) noexcept {
  const X11Rect btn = ComputeDisclosureTuckButtonRect(width, height);
  const X11Rect collapse_hit = ComputeDisclosureCollapseHitRect(width, height);
  constexpr int kHitPad = 4;
  const int x0 = std::max(0, btn.x - kHitPad);
  const int y0 = std::max(0, btn.y - kHitPad);
  const int x1 = std::min(collapse_hit.x, btn.x + btn.width + kHitPad);
  const int y1 = std::min(std::max(1, height), btn.y + btn.height + kHitPad);
  return X11Rect{x0, y0, std::max(0, x1 - x0), std::max(0, y1 - y0)};
}

bool IsPointInRect(int px, int py, const X11Rect& rect) noexcept {
  return px >= rect.x && px < rect.x + rect.width &&
         py >= rect.y && py < rect.y + rect.height;
}

X11DisclosureAdapter::X11DisclosureAdapter(
    std::shared_ptr<X11Connection> connection) noexcept
    : connection_(std::move(connection)) {}

X11DisclosureAdapter::~X11DisclosureAdapter() { DestroyWindow(); }

ReadinessState X11DisclosureAdapter::ProbeReadiness() {
  return Dpy(connection_) != nullptr ? ReadinessState::kReady
                                     : ReadinessState::kUnavailable;
}

void DrawX11TinyRobot(Display* display, Window window, GC gc, int x, int y,
                      int frame, bool active, unsigned long background,
                      unsigned long foreground) {
  static constexpr int kAntennaDy[4] = {0, -2, -1, 0};
  static constexpr int kEyeDx[4] = {0, 1, 0, -1};
  static constexpr int kRightArmDy[4] = {0, -2, -4, -2};
  static constexpr int kLeftArmDy[4] = {0, -1, 0, -2};
  const int f = active ? (frame & 3) : 0;
  const int ant_dy = active ? kAntennaDy[f] : 0;
  const int eye_dx = active ? kEyeDx[f] : 0;
  const int rarm_dy = active ? kRightArmDy[f] : 0;
  const int larm_dy = active ? kLeftArmDy[f] : 0;

  XSetForeground(display, gc, foreground);
  // Antenna stem + glowing orb.
  XFillRectangle(display, window, gc, x + 9, y + 3 + ant_dy, 2, 3);
  XFillRectangle(display, window, gc, x + 8, y + 1 + ant_dy, 4, 3);

  // Articulated side arms.
  XFillRectangle(display, window, gc, x + 1, y + 10 + larm_dy, 2, 5);
  XFillRectangle(display, window, gc, x + 17, y + 10 + rarm_dy, 2, 5);

  // Robot head block + contrasting eyes + chin line.
  XFillRectangle(display, window, gc, x + 4, y + 6, 12, 11);
  XSetForeground(display, gc, background);
  const int eye_h = (active && f == 2) ? 1 : 3;
  const int eye_y = y + 9 + (active && f == 2 ? 1 : 0);
  XFillRectangle(display, window, gc, x + 6 + eye_dx, eye_y, 2, eye_h);
  XFillRectangle(display, window, gc, x + 12 + eye_dx, eye_y, 2, eye_h);
  XFillRectangle(display, window, gc, x + 7, y + 14, 6, 1);
  XSetForeground(display, gc, foreground);
}

void X11DisclosureAdapter::SnapshotActivity(std::int64_t now_ms,
                                            bool* active,
                                            int* frame) const noexcept {
  std::lock_guard<std::mutex> lock(activity_mutex_);
  *active = activity_state_.IsActive(now_ms);
  *frame = activity_state_.Frame(now_ms);
}

void DrawX11TuckedChevron(Display* display, Window window, GC gc,
                          int width, int height,
                          common::LocalIndicatorEdge edge,
                          unsigned long pixel) {
  XSetForeground(display, gc, pixel);
  const int cx = width / 2;
  const int cy = height / 2;
  switch (edge) {
    case common::LocalIndicatorEdge::kRight:
      // '<' chevron centered vertically
      XFillRectangle(display, window, gc, cx - 1, cy - 1, 2, 2);
      XFillRectangle(display, window, gc, cx, cy - 3, 2, 2);
      XFillRectangle(display, window, gc, cx, cy + 1, 2, 2);
      break;
    case common::LocalIndicatorEdge::kLeft:
      // '>' chevron centered vertically
      XFillRectangle(display, window, gc, cx, cy - 1, 2, 2);
      XFillRectangle(display, window, gc, cx - 1, cy - 3, 2, 2);
      XFillRectangle(display, window, gc, cx - 1, cy + 1, 2, 2);
      break;
    case common::LocalIndicatorEdge::kTop:
      // 'v' chevron centered horizontally
      XFillRectangle(display, window, gc, cx - 1, cy, 2, 2);
      XFillRectangle(display, window, gc, cx - 3, cy - 1, 2, 2);
      XFillRectangle(display, window, gc, cx + 1, cy - 1, 2, 2);
      break;
    case common::LocalIndicatorEdge::kBottom:
      // '^' chevron centered horizontally
      XFillRectangle(display, window, gc, cx - 1, cy - 1, 2, 2);
      XFillRectangle(display, window, gc, cx - 3, cy, 2, 2);
      XFillRectangle(display, window, gc, cx + 1, cy, 2, 2);
      break;
  }
}

int X11DisclosureAdapter::DesiredWidthLocked() const noexcept {
  if (tucked_.load()) {
    return common::LocalIndicatorTuckedSize(anchor_.edge).width;
  }
  if (!collapsed_.load()) return kDisclosureExpandedWidth;
  bool activity_active = false;
  int frame = 0;
  SnapshotActivity(NowMicroseconds() / 1000, &activity_active, &frame);
  return common::LocalIndicatorCollapsedWidth(viewers_.load(),
                                              controllers_.load(),
                                              activity_active);
}

int X11DisclosureAdapter::DesiredHeightLocked() const noexcept {
  if (tucked_.load()) {
    return common::LocalIndicatorTuckedSize(anchor_.edge).height;
  }
  return collapsed_.load() ? kDisclosureCollapsedHeight
                           : kDisclosureExpandedHeight;
}

X11Rect X11DisclosureAdapter::DesiredGeometryLocked() const noexcept {
  Display* display = Dpy(connection_);
  if (display == nullptr) return X11Rect{};
  const int screen = DefaultScreen(display);
  const X11Rect work = ResolveDisclosureWorkArea(display, screen);
  const common::LocalIndicatorRect target =
      common::LocalIndicatorAnchorGeometry(
          common::LocalIndicatorRect{work.x, work.y, work.width, work.height},
          DesiredWidthLocked(), DesiredHeightLocked(),
          common::LocalIndicatorResolveDisplayMode(collapsed_.load(),
                                                   tucked_.load()),
          kDisclosureMargin, anchor_);
  return X11Rect{target.x, target.y, target.width, target.height};
}

void X11DisclosureAdapter::NotifyActivity() noexcept {
  std::lock_guard<std::mutex> lock(activity_mutex_);
  activity_state_.RecordEvent(NowMicroseconds() / 1000);
}

void X11DisclosureAdapter::SetOpenManagementHandlerForTest(
    std::function<void()> handler) {
  std::lock_guard<std::mutex> lock(state_mutex_);
  open_management_handler_for_test_ = std::move(handler);
}

void X11DisclosureAdapter::SetStatePathForTest(std::string path) {
  std::lock_guard<std::mutex> lock(state_mutex_);
  state_path_for_test_ = std::move(path);
}

namespace {

std::string ResolveLinuxDisclosureStatePath(const std::string& override_path) {
  if (!override_path.empty()) return override_path;
  if (const char* env_path = std::getenv("IMCODES_DISCLOSURE_STATE_PATH");
      env_path != nullptr && env_path[0] != '\0') {
    return std::string(env_path);
  }
  if (const char* xdg = std::getenv("XDG_STATE_HOME");
      xdg != nullptr && xdg[0] == '/') {
    return std::string(xdg) + "/imcodes/disclosure-indicator.state";
  }
  if (const char* home = std::getenv("HOME");
      home != nullptr && home[0] == '/') {
    return std::string(home) +
           "/.local/state/imcodes/disclosure-indicator.state";
  }
  return "/var/lib/imcodes-node/disclosure-indicator.state";
}

void EnsureParentDirsPosix(const std::string& file_path) noexcept {
  const std::size_t slash = file_path.rfind('/');
  if (slash == std::string::npos || slash == 0) return;
  const std::string dir = file_path.substr(0, slash);
  for (std::size_t i = 1; i < dir.size(); ++i) {
    if (dir[i] != '/') continue;
    (void)mkdir(dir.substr(0, i).c_str(), 0700);
  }
  (void)mkdir(dir.c_str(), 0700);
}

bool AtomicWriteLinuxStateFile(const std::string& path,
                               const std::string& data) noexcept {
  if (path.empty()) return false;
  EnsureParentDirsPosix(path);
  static std::atomic<std::uint64_t> temp_seq{0};
  const std::string tmp_path =
      path + ".tmp." + std::to_string(static_cast<long>(getpid())) + "." +
      std::to_string(temp_seq.fetch_add(1, std::memory_order_relaxed));
  const int fd = open(tmp_path.c_str(),
                      O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
  if (fd < 0) return false;

  std::size_t offset = 0;
  bool ok = true;
  while (offset < data.size()) {
    const ssize_t written =
        write(fd, data.data() + offset, data.size() - offset);
    if (written < 0) {
      if (errno == EINTR) continue;
      ok = false;
      break;
    }
    if (written == 0) {
      ok = false;
      break;
    }
    offset += static_cast<std::size_t>(written);
  }
  if (ok && fsync(fd) != 0 && errno != EINVAL && errno != ENOTSUP) {
    ok = false;
  }
  if (close(fd) != 0) {
    ok = false;
  }
  if (!ok) {
    (void)unlink(tmp_path.c_str());
    return false;
  }
  if (rename(tmp_path.c_str(), path.c_str()) != 0) {
    (void)unlink(tmp_path.c_str());
    return false;
  }
  return true;
}

bool ReadLinuxStateFile(
    const std::string& path,
    common::LocalIndicatorPersistedState* out) noexcept {
  if (path.empty() || out == nullptr) return false;
  const int fd = open(path.c_str(), O_RDONLY | O_CLOEXEC);
  if (fd < 0) return false;
  std::string buffer;
  char chunk[512];
  while (buffer.size() <= 4096) {
    const ssize_t n = read(fd, chunk, sizeof(chunk));
    if (n < 0) {
      if (errno == EINTR) continue;
      (void)close(fd);
      return false;
    }
    if (n == 0) break;
    buffer.append(chunk, static_cast<std::size_t>(n));
  }
  (void)close(fd);
  if (buffer.size() > 4096) return false;
  return common::LocalIndicatorParseState(buffer, out);
}

}  // namespace

void X11DisclosureAdapter::LoadPersistedPlacementLocked(
    int work_x, int work_y, int work_w, int work_h) noexcept {
  common::LocalIndicatorPersistedState persisted{};
  const std::string path =
      ResolveLinuxDisclosureStatePath(state_path_for_test_);
  if (!ReadLinuxStateFile(path, &persisted)) {
    anchor_ = common::LocalIndicatorAnchorState{};
    tucked_ = false;
    collapsed_ = true;
    return;
  }
  bool restored_tucked = false;
  common::LocalIndicatorApplyPersistedState(
      persisted, common::LocalIndicatorRect{work_x, work_y, work_w, work_h},
      &anchor_, &restored_tucked);
  tucked_ = restored_tucked;
  // Always launch compact or tucked on startup; never restore expanded state.
  collapsed_ = true;
}

void X11DisclosureAdapter::PersistPlacementLocked() const noexcept {
  const std::string path =
      ResolveLinuxDisclosureStatePath(state_path_for_test_);
  const common::LocalIndicatorPersistedState state =
      common::LocalIndicatorPersistedStateFromAnchor(anchor_, tucked_.load());
  const std::string encoded = common::LocalIndicatorSerializeState(state);
  (void)AtomicWriteLinuxStateFile(path, encoded);
}

void X11DisclosureAdapter::ApplyRoundedShapeLocked(int width, int height,
                                                   bool collapsed,
                                                   bool tucked) noexcept {
  Display* display = Dpy(connection_);
  if (display == nullptr || window_ == 0 || width <= 0 || height <= 0) return;
  int shape_event = 0;
  int shape_error = 0;
  if (XShapeQueryExtension(display, &shape_event, &shape_error) == 0) return;
  Pixmap mask = XCreatePixmap(display, window_, static_cast<unsigned int>(width),
                              static_cast<unsigned int>(height), 1);
  if (mask == 0) return;
  GC mask_gc = XCreateGC(display, mask, 0, nullptr);
  if (mask_gc == nullptr) {
    XFreePixmap(display, mask);
    return;
  }
  XSetForeground(display, mask_gc, 0);
  XFillRectangle(display, mask, mask_gc, 0, 0,
                 static_cast<unsigned int>(width),
                 static_cast<unsigned int>(height));
  XSetForeground(display, mask_gc, 1);
  const int radius = tucked ? kDisclosureTuckedRadius
                            : (collapsed ? kDisclosureCollapsedRadius
                                         : kDisclosureExpandedRadius);
  FillRoundedRect(display, mask, mask_gc, 0, 0, width, height, radius);
  XShapeCombineMask(display, window_, ShapeBounding, 0, 0, mask, ShapeSet);
  XFreeGC(display, mask_gc);
  XFreePixmap(display, mask);
}

void X11DisclosureAdapter::DrawLocked() {
  Display* display = Dpy(connection_);
  if (display == nullptr || window_ == 0) return;
  const int screen = DefaultScreen(display);
  GC gc = reinterpret_cast<GC>(gc_);
  const auto viewers = viewers_.load();
  const auto controllers = controllers_.load();
  const bool paused = access_paused_.load();
  const bool collapsed = collapsed_.load();
  const bool tucked = tucked_.load();
  bool activity_active = false;
  int frame = 0;
  SnapshotActivity(NowMicroseconds() / 1000, &activity_active, &frame);
  // Draw strictly against the already-presented X11 window geometry; only
  // ResizeDisclosureLocked / XCreateWindow updates actual_window_width_.
  const int width = actual_window_width_;
  const int height = actual_window_height_;
  actual_drawn_edge_ = anchor_.edge;
  last_drawn_frame_ = (!tucked && activity_active) ? frame : -1;

  const DisclosurePalette palette =
      CurrentDisclosurePalette(paused, viewers, controllers);
  const unsigned long surface_pixel =
      ResolveX11ColorPixel(display, screen, palette.surface);
  const unsigned long border_pixel =
      ResolveX11ColorPixel(display, screen, palette.border);
  const unsigned long title_pixel =
      ResolveX11ColorPixel(display, screen, palette.title);
  const unsigned long detail_pixel =
      ResolveX11ColorPixel(display, screen, palette.detail);

  const int radius = tucked ? kDisclosureTuckedRadius
                            : (collapsed ? kDisclosureCollapsedRadius
                                         : kDisclosureExpandedRadius);
  XSetForeground(display, gc, border_pixel);
  XFillRectangle(display, window_, gc, 0, 0,
                 static_cast<unsigned int>(width),
                 static_cast<unsigned int>(height));
  if (width > 4 && height > 4) {
    XSetForeground(display, gc, surface_pixel);
    FillRoundedRect(display, window_, gc, 2, 2, width - 4, height - 4,
                    std::max(1, radius - 2));
  }

  if (tucked) {
    DrawX11TuckedChevron(display, window_, gc, width, height, anchor_.edge,
                         border_pixel);
  } else if (collapsed) {
    XSetForeground(display, gc, border_pixel);
    const char arrow[] = {common::LocalIndicatorExpandChevron(anchor_.edge),
                          '\0'};
    XDrawString(display, window_, gc, 7, height / 2 + 5, arrow, 1);
    const std::string badge = common::LocalIndicatorBadgeText(viewers);
    if (width >= common::kLocalIndicatorActiveWidth &&
        (viewers > 0 || controllers > 0 || activity_active)) {
      DrawX11TinyRobot(display, window_, gc, 20, 9, frame, activity_active,
                       surface_pixel, border_pixel);
      if (!badge.empty()) {
        XSetForeground(display, gc, border_pixel);
        XFillArc(display, window_, gc, 46, 7, 24, 24, 0, 360 * 64);
        XSetForeground(display, gc, surface_pixel);
        XDrawString(display, window_, gc, badge.size() > 1 ? 51 : 55,
                    height / 2 + 5, badge.c_str(),
                    static_cast<int>(badge.size()));
      } else {
        XSetForeground(display, gc, border_pixel);
        XFillArc(display, window_, gc, 54, 15, 8, 8, 0, 360 * 64);
      }
    } else if (!badge.empty()) {
      XSetForeground(display, gc, border_pixel);
      XFillArc(display, window_, gc, 26, 7, 24, 24, 0, 360 * 64);
      XSetForeground(display, gc, surface_pixel);
      XDrawString(display, window_, gc, badge.size() > 1 ? 31 : 35,
                  height / 2 + 5, badge.c_str(),
                  static_cast<int>(badge.size()));
    } else if (!DrawX11BrandLogo(display, screen, window_, gc, 25,
                                 (height - kDisclosureLogoSize) / 2,
                                 kDisclosureLogoSize)) {
      XSetForeground(display, gc, border_pixel);
      XFillArc(display, window_, gc, 33, height / 2 - 4, 8, 8, 0, 360 * 64);
    }
  } else {
    const int logo_x = 16;
    const int logo_y = 14;
    if (!DrawX11BrandLogo(display, screen, window_, gc, logo_x, logo_y,
                          kDisclosureLogoSize)) {
      XSetForeground(display, gc, border_pixel);
      XFillArc(display, window_, gc, logo_x + 4, logo_y + 4, 12, 12, 0,
               360 * 64);
    }

    XSetForeground(display, gc, title_pixel);
    const std::string heading = (width >= 280)
        ? (std::string(common::kAiDeskProductName) + " - Remote Desktop")
        : std::string(common::kAiDeskProductName);
    XDrawString(display, window_, gc, logo_x + kDisclosureLogoSize + 10, 29,
                heading.c_str(), static_cast<int>(heading.size()));

    XSetForeground(display, gc, detail_pixel);
    const std::string status = paused
        ? "REMOTE ACCESS PAUSED"
        : (viewers == 0 && controllers == 0)
        ? "IDLE - CLICK TO OPEN PANEL"
        : std::to_string(viewers) + " VIEWING - " +
              std::to_string(controllers) + " CONTROLLING";
    XDrawString(display, window_, gc, 18, 60, status.c_str(),
                static_cast<int>(status.size()));

    const unsigned long collapse_fill =
        ResolveX11ColorPixel(display, screen, palette.collapse_fill);
    const unsigned long collapse_border =
        ResolveX11ColorPixel(display, screen, palette.collapse_border);
    const unsigned long collapse_arrow =
        ResolveX11ColorPixel(display, screen, palette.collapse_arrow);

    const X11Rect tuck_btn = ComputeDisclosureTuckButtonRect(width, height);
    XSetForeground(display, gc, collapse_border);
    FillRoundedRect(display, window_, gc, tuck_btn.x, tuck_btn.y,
                    tuck_btn.width, tuck_btn.height, 8);
    if (tuck_btn.width > 2 && tuck_btn.height > 2) {
      XSetForeground(display, gc, collapse_fill);
      FillRoundedRect(display, window_, gc, tuck_btn.x + 1, tuck_btn.y + 1,
                      tuck_btn.width - 2, tuck_btn.height - 2, 7);
    }
    XSetForeground(display, gc, collapse_arrow);
    XFillRectangle(display, window_, gc,
                   tuck_btn.x + std::max(4, tuck_btn.width / 2 - 4),
                   tuck_btn.y + tuck_btn.height / 2, 8, 2);

    const X11Rect btn = ComputeDisclosureCollapseButtonRect(width, height);
    XSetForeground(display, gc, collapse_border);
    FillRoundedRect(display, window_, gc, btn.x, btn.y, btn.width, btn.height, 8);
    if (btn.width > 2 && btn.height > 2) {
      XSetForeground(display, gc, collapse_fill);
      FillRoundedRect(display, window_, gc, btn.x + 1, btn.y + 1,
                      btn.width - 2, btn.height - 2, 7);
    }
    XSetForeground(display, gc, collapse_arrow);
    const char collapse[] = {common::LocalIndicatorCollapseChevron(anchor_.edge),
                             '\0'};
    XDrawString(display, window_, gc, btn.x + std::max(2, btn.width / 2 - 3),
                btn.y + std::max(10, btn.height / 2 + 4), collapse, 1);
  }
  XFlush(display);
}

void X11DisclosureAdapter::ResizeDisclosureLocked() {
  Display* display = Dpy(connection_);
  if (display == nullptr || window_ == 0) return;
  const bool collapsed = collapsed_.load();
  const bool tucked = tucked_.load();
  const X11Rect geom = DesiredGeometryLocked();
  const bool size_or_shape_changed =
      !has_applied_shape_ || geom.width != actual_window_width_ ||
      geom.height != actual_window_height_ ||
      collapsed != actual_shape_collapsed_ ||
      tucked != actual_shape_tucked_;
  if (geom.x != actual_window_x_ || geom.y != actual_window_y_ ||
      geom.width != actual_window_width_ ||
      geom.height != actual_window_height_) {
    XMoveResizeWindow(display, window_, geom.x, geom.y,
                      static_cast<unsigned int>(geom.width),
                      static_cast<unsigned int>(geom.height));
    actual_window_x_ = geom.x;
    actual_window_y_ = geom.y;
    actual_window_width_ = geom.width;
    actual_window_height_ = geom.height;
  }
  if (size_or_shape_changed) {
    ApplyRoundedShapeLocked(geom.width, geom.height, collapsed, tucked);
    actual_shape_collapsed_ = collapsed;
    actual_shape_tucked_ = tucked;
    has_applied_shape_ = true;
  }
  XMapRaised(display, window_);
  DrawLocked();
}

void X11DisclosureAdapter::UpdateDragPositionLocked(int cur_rx, int cur_ry) {
  Display* display = Dpy(connection_);
  if (display == nullptr || window_ == 0) return;
  const int screen = DefaultScreen(display);
  const X11Rect work = ResolveDisclosureWorkArea(display, screen);
  const int raw_x = gesture_.origin_x + (cur_rx - gesture_.press_x);
  const int raw_y = gesture_.origin_y + (cur_ry - gesture_.press_y);
  const auto prev_edge = anchor_.edge;
  common::LocalIndicatorRecordDragAnchor(
      anchor_,
      common::LocalIndicatorRect{work.x, work.y, work.width, work.height},
      common::LocalIndicatorRect{raw_x, raw_y, actual_window_width_,
                                 actual_window_height_});
  if (anchor_.anchor_x != actual_window_x_ ||
      anchor_.anchor_y != actual_window_y_) {
    XMoveWindow(display, window_, anchor_.anchor_x, anchor_.anchor_y);
    actual_window_x_ = anchor_.anchor_x;
    actual_window_y_ = anchor_.anchor_y;
  }
  if (anchor_.edge != prev_edge) {
    DrawLocked();
  } else {
    XFlush(display);
  }
}

void X11DisclosureAdapter::CancelPointerGestureLocked(bool release_grab) {
  const bool was_dragging = gesture_.Cancel();
  Display* display = Dpy(connection_);
  if (release_grab && display != nullptr) {
    XUngrabPointer(display, CurrentTime);
    XFlush(display);
  }
  if (was_dragging) {
    if (tucked_.load()) {
      ResizeDisclosureLocked();
    }
    PersistPlacementLocked();
  }
}

void X11DisclosureAdapter::RedrawLoop() {
  Display* display = Dpy(connection_);
  while (running_.load(std::memory_order_relaxed)) {
    bool open_management = false;
    bool sleep_fast = false;
    std::function<void()> test_open_handler;
    {
      std::lock_guard<std::mutex> lock(state_mutex_);
      // XCheckWindowEvent, not XNextEvent/XPending: this Display connection is
      // shared with the capture/input/clipboard adapters (each running on its
      // own thread), and a plain XNextEvent here would dequeue events
      // belonging to THEM -- most dangerously the clipboard adapter's
      // SelectionRequest events, silently breaking clipboard while this
      // indicator is showing. XCheckWindowEvent only ever removes events for
      // this exact window and mask, leaving everything else in the queue for
      // its own owner to find.
      XEvent event;
      bool saw_expose = false;
      constexpr long kEventMask = ExposureMask | ButtonPressMask |
                                  ButtonReleaseMask | PointerMotionMask |
                                  FocusChangeMask | LeaveWindowMask |
                                  StructureNotifyMask;
      while (XCheckWindowEvent(display, window_, kEventMask, &event)) {
        if (event.type == Expose) saw_expose = true;
        if (event.type == FocusOut || event.type == UnmapNotify ||
            (event.type == LeaveNotify &&
             event.xcrossing.mode == NotifyGrab)) {
          CancelPointerGestureLocked(true);
          saw_expose = false;
          continue;
        }
        if (event.type == ButtonPress && event.xbutton.button == Button1) {
          gesture_.BeginLeft(event.xbutton.x_root, event.xbutton.y_root,
                             actual_window_x_, actual_window_y_);
        } else if (event.type == ButtonPress &&
                   event.xbutton.button == Button3) {
          gesture_.BeginRight(event.xbutton.x_root, event.xbutton.y_root);
        } else if (event.type == MotionNotify && gesture_.left_down) {
          if (gesture_.MoveLeft(event.xmotion.x_root, event.xmotion.y_root)) {
            UpdateDragPositionLocked(event.xmotion.x_root,
                                     event.xmotion.y_root);
          }
        } else if (event.type == ButtonRelease &&
                   event.xbutton.button == Button1) {
          const auto outcome = gesture_.EndLeft(event.xbutton.x_root,
                                                event.xbutton.y_root);
          if (outcome == common::LocalIndicatorGestureTracker::
                             LeftReleaseOutcome::kIgnore) {
            continue;
          }
          if (outcome == common::LocalIndicatorGestureTracker::
                             LeftReleaseOutcome::kDrag) {
            UpdateDragPositionLocked(event.xbutton.x_root,
                                     event.xbutton.y_root);
            if (tucked_.load()) {
              ResizeDisclosureLocked();
            }
            PersistPlacementLocked();
            saw_expose = false;
            continue;
          }
          if (tucked_.load()) {
            tucked_ = false;
            collapsed_ = true;
            collapse_deadline_ms_ = 0;
            ResizeDisclosureLocked();
            PersistPlacementLocked();
            saw_expose = false;
            continue;
          }
          const bool collapsed = collapsed_.load();
          const X11Rect collapse_hit = ComputeDisclosureCollapseHitRect(
              actual_window_width_, actual_window_height_);
          const X11Rect tuck_hit = ComputeDisclosureTuckHitRect(
              actual_window_width_, actual_window_height_);
          if (collapsed ||
              IsPointInRect(event.xbutton.x, event.xbutton.y, collapse_hit)) {
            const bool next_collapsed = !collapsed;
            collapsed_ = next_collapsed;
            collapse_deadline_ms_ =
                (!next_collapsed && viewers_.load() > 0)
                    ? NowMicroseconds() / 1000 +
                          common::kLocalIndicatorAutoCollapseDelayMs
                    : 0;
            ResizeDisclosureLocked();
            saw_expose = false;
            continue;
          }
          if (IsPointInRect(event.xbutton.x, event.xbutton.y, tuck_hit)) {
            tucked_ = true;
            collapsed_ = true;
            collapse_deadline_ms_ = 0;
            ResizeDisclosureLocked();
            PersistPlacementLocked();
            saw_expose = false;
            continue;
          }
          open_management = true;
          test_open_handler = open_management_handler_for_test_;
        } else if (event.type == ButtonRelease &&
                   event.xbutton.button == Button3) {
          if (gesture_.EndRightAsClick(event.xbutton.x_root,
                                       event.xbutton.y_root) &&
              collapsed_.load() && !tucked_.load()) {
            tucked_ = true;
            collapse_deadline_ms_ = 0;
            ResizeDisclosureLocked();
            PersistPlacementLocked();
            saw_expose = false;
          }
        }
      }
      sleep_fast = gesture_.left_down;
      const std::int64_t now_ms = NowMicroseconds() / 1000;
      const std::int64_t deadline = collapse_deadline_ms_.load();
      bool activity_active = false;
      int frame = 0;
      if (collapsed_.load() && !tucked_.load()) {
        SnapshotActivity(now_ms, &activity_active, &frame);
      }
      if (!collapsed_.load() && !tucked_.load() && deadline > 0 &&
          now_ms >= deadline && viewers_.load() > 0) {
        collapsed_ = true;
        collapse_deadline_ms_ = 0;
        ResizeDisclosureLocked();
      } else if (!gesture_.dragging) {
        const X11Rect desired = DesiredGeometryLocked();
        if (desired.x != actual_window_x_ || desired.y != actual_window_y_ ||
            desired.width != actual_window_width_ ||
            desired.height != actual_window_height_) {
          ResizeDisclosureLocked();
        } else if (saw_expose ||
                   anchor_.edge != actual_drawn_edge_ ||
                   (collapsed_.load() && !tucked_.load() &&
                    (activity_active ? frame != last_drawn_frame_
                                     : last_drawn_frame_ != -1))) {
          DrawLocked();
        }
      } else if (saw_expose) {
        DrawLocked();
      }
    }
    if (open_management) {
      if (test_open_handler) {
        test_open_handler();
      } else {
        const pid_t child = fork();
        if (child == 0) {
          const pid_t launcher = fork();
          if (launcher == 0) {
            // The node decides how the panel opens (native window, app-mode browser, single instance); only when it cannot
            // (older node, failure, no answer) does the indicator open the URL itself, as it always did.
            if (common::RequestLocalManagementWindow()) _exit(0);
            execlp("xdg-open", "xdg-open", common::kLocalManagementUrl,
                   static_cast<char*>(nullptr));
            _exit(127);
          }
          _exit(launcher < 0 ? 127 : 0);
        }
        if (child > 0) waitpid(child, nullptr, 0);
      }
    }
    std::this_thread::sleep_for(
        std::chrono::milliseconds(sleep_fast ? 16 : 100));
  }
}

bool X11DisclosureAdapter::Show(std::uint32_t viewers,
                                std::uint32_t controllers) {
  Display* display = Dpy(connection_);
  if (display == nullptr) return false;

  std::lock_guard<std::mutex> lock(state_mutex_);
  text_ = access_paused_.load()
      ? "REMOTE ACCESS PAUSED"
      : viewers == 0
      ? "IDLE - CLICK TO OPEN PANEL"
      : std::to_string(viewers) + " VIEWING - " +
            std::to_string(controllers) + " CONTROLLING";
  viewers_.store(viewers);
  controllers_.store(controllers);
  if (viewers == 0) {
    collapsed_ = true;
    collapse_deadline_ms_ = 0;
  }

  if (window_ != 0) {
    ResizeDisclosureLocked();
    return true;
  }

  const int screen = DefaultScreen(display);
  if (!has_loaded_persisted_state_) {
    has_loaded_persisted_state_ = true;
    const X11Rect work = ResolveDisclosureWorkArea(display, screen);
    LoadPersistedPlacementLocked(work.x, work.y, work.width, work.height);
  }
  const bool collapsed = collapsed_.load();
  const bool tucked = tucked_.load();
  const X11Rect geom = DesiredGeometryLocked();

  XSetWindowAttributes attributes;
  attributes.override_redirect = True;  // Bypasses the window manager
                                        // entirely: no decoration, and always
                                        // stacked above ordinary (WM-managed)
                                        // windows -- exactly what an
                                        // indicator the local user must be
                                        // able to see needs, without
                                        // depending on any particular WM's
                                        // cooperation with "always on top".
  attributes.background_pixel = ResolveX11ColorPixel(
      display, screen, DisclosureRgb{kSurfaceR, kSurfaceG, kSurfaceB});
  attributes.event_mask = ExposureMask | ButtonPressMask | ButtonReleaseMask |
                          PointerMotionMask | FocusChangeMask |
                          LeaveWindowMask | StructureNotifyMask;
  window_ = XCreateWindow(
      display, DefaultRootWindow(display), geom.x, geom.y,
      static_cast<unsigned int>(geom.width),
      static_cast<unsigned int>(geom.height), 0, CopyFromParent, InputOutput,
      CopyFromParent, CWOverrideRedirect | CWBackPixel | CWEventMask,
      &attributes);
  if (window_ == 0) return false;
  actual_window_x_ = geom.x;
  actual_window_y_ = geom.y;
  actual_window_width_ = geom.width;
  actual_window_height_ = geom.height;
  gc_ = static_cast<unsigned long>(reinterpret_cast<uintptr_t>(
      XCreateGC(display, window_, 0, nullptr)));
  ApplyRoundedShapeLocked(geom.width, geom.height, collapsed, tucked);
  actual_shape_collapsed_ = collapsed;
  actual_shape_tucked_ = tucked;
  has_applied_shape_ = true;
  XMapRaised(display, window_);
  DrawLocked();

  running_ = true;
  redraw_thread_ = std::thread(&X11DisclosureAdapter::RedrawLoop, this);
  return true;
}

void X11DisclosureAdapter::Hide() noexcept {
  // Session end returns to an idle affordance instead of making the agent
  // disappear. The destructor owns actual teardown.
  (void)Show(0, 0);
}

void X11DisclosureAdapter::SetAccessPaused(bool paused) noexcept {
  std::lock_guard<std::mutex> lock(state_mutex_);
  access_paused_ = paused;
  const auto viewers = viewers_.load();
  const auto controllers = controllers_.load();
  text_ = paused
      ? "REMOTE ACCESS PAUSED"
      : viewers == 0
      ? "IDLE - CLICK TO OPEN PANEL"
      : std::to_string(viewers) + " VIEWING - " +
            std::to_string(controllers) + " CONTROLLING";
  const X11Rect desired = DesiredGeometryLocked();
  if (desired.x != actual_window_x_ || desired.y != actual_window_y_ ||
      desired.width != actual_window_width_ ||
      desired.height != actual_window_height_) {
    ResizeDisclosureLocked();
  } else {
    DrawLocked();
  }
}

void X11DisclosureAdapter::DestroyWindow() noexcept {
  running_ = false;
  if (redraw_thread_.joinable()) redraw_thread_.join();
  std::lock_guard<std::mutex> lock(state_mutex_);
  Display* display = Dpy(connection_);
  if (display != nullptr && window_ != 0) {
    if (gc_ != 0) XFreeGC(display, reinterpret_cast<GC>(gc_));
    XDestroyWindow(display, window_);
    XFlush(display);
  }
  window_ = 0;
  gc_ = 0;
  gesture_.Cancel();
  actual_window_x_ = 0;
  actual_window_y_ = 0;
  has_applied_shape_ = false;
}

}  // namespace imcodes::remote_desktop::linux_platform
