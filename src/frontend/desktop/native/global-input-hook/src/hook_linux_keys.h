#pragma once

// The part of the Linux hook that decides, without touching X11 or D-Bus:
// which key a binding names for each backend, which backend a session gets,
// and when a held binding goes down and up. It compiles
// on any host, so its test runs wherever the suite does.

#include <functional>
#include <optional>
#include <string>
#include <utility>

#include "platform_hook.h"

namespace animama_linux {

// One row per key a binding may name. DOM KeyboardEvent.code names a physical
// key. On Linux the kernel reports it as an evdev scan code, and every current
// X server adds 8 to make the X key code, whatever the keyboard layout. The
// desktop portal instead takes an xkbcommon key name (the XKB_KEY_ constants
// without their prefix); the name here is the one that key produces on a US
// layout, which is all a preferred trigger needs to be: the desktop decides.
struct Key {
  const char *code;
  int evdev;
  const char *keysym;
};

inline constexpr Key kKeys[] = {
    {"Escape", 1, "Escape"},
    {"Digit1", 2, "1"},
    {"Digit2", 3, "2"},
    {"Digit3", 4, "3"},
    {"Digit4", 5, "4"},
    {"Digit5", 6, "5"},
    {"Digit6", 7, "6"},
    {"Digit7", 8, "7"},
    {"Digit8", 9, "8"},
    {"Digit9", 10, "9"},
    {"Digit0", 11, "0"},
    {"Minus", 12, "minus"},
    {"Equal", 13, "equal"},
    {"Backspace", 14, "BackSpace"},
    {"Tab", 15, "Tab"},
    {"KeyQ", 16, "q"},
    {"KeyW", 17, "w"},
    {"KeyE", 18, "e"},
    {"KeyR", 19, "r"},
    {"KeyT", 20, "t"},
    {"KeyY", 21, "y"},
    {"KeyU", 22, "u"},
    {"KeyI", 23, "i"},
    {"KeyO", 24, "o"},
    {"KeyP", 25, "p"},
    {"BracketLeft", 26, "bracketleft"},
    {"BracketRight", 27, "bracketright"},
    {"Enter", 28, "Return"},
    {"KeyA", 30, "a"},
    {"KeyS", 31, "s"},
    {"KeyD", 32, "d"},
    {"KeyF", 33, "f"},
    {"KeyG", 34, "g"},
    {"KeyH", 35, "h"},
    {"KeyJ", 36, "j"},
    {"KeyK", 37, "k"},
    {"KeyL", 38, "l"},
    {"Semicolon", 39, "semicolon"},
    {"Quote", 40, "apostrophe"},
    {"Backquote", 41, "grave"},
    {"Backslash", 43, "backslash"},
    {"KeyZ", 44, "z"},
    {"KeyX", 45, "x"},
    {"KeyC", 46, "c"},
    {"KeyV", 47, "v"},
    {"KeyB", 48, "b"},
    {"KeyN", 49, "n"},
    {"KeyM", 50, "m"},
    {"Comma", 51, "comma"},
    {"Period", 52, "period"},
    {"Slash", 53, "slash"},
    {"Space", 57, "space"},
    {"F1", 59, "F1"},
    {"F2", 60, "F2"},
    {"F3", 61, "F3"},
    {"F4", 62, "F4"},
    {"F5", 63, "F5"},
    {"F6", 64, "F6"},
    {"F7", 65, "F7"},
    {"F8", 66, "F8"},
    {"F9", 67, "F9"},
    {"F10", 68, "F10"},
    {"F11", 87, "F11"},
    {"F12", 88, "F12"},
    {"NumpadEnter", 96, "KP_Enter"},
    {"Home", 102, "Home"},
    {"ArrowUp", 103, "Up"},
    {"PageUp", 104, "Page_Up"},
    {"ArrowLeft", 105, "Left"},
    {"ArrowRight", 106, "Right"},
    {"End", 107, "End"},
    {"ArrowDown", 108, "Down"},
    {"PageDown", 109, "Page_Down"},
    {"Insert", 110, "Insert"},
    {"Delete", 111, "Delete"},
    {"F13", 183, "F13"},
    {"F14", 184, "F14"},
    {"F15", 185, "F15"},
    {"F16", 186, "F16"},
    {"F17", 187, "F17"},
    {"F18", 188, "F18"},
    {"F19", 189, "F19"},
    {"F20", 190, "F20"},
    {"F21", 191, "F21"},
    {"F22", 192, "F22"},
    {"F23", 193, "F23"},
    {"F24", 194, "F24"},
};

inline const Key *FindKey(const std::string &code) {
  for (const Key &key : kKeys)
    if (code == key.code)
      return &key;
  return nullptr;
}

inline std::optional<int> XKeyCode(const std::string &code) {
  const Key *key = FindKey(code);
  return key ? std::optional<int>(key->evdev + 8) : std::nullopt;
}

// The trigger a keyboard binding asks the desktop portal for, in the XDG
// shortcuts specification's form: modifiers, then one key name, joined by
// "+". The portal binds keys only, so a mouse binding has none.
inline std::optional<std::string> PortalTrigger(const HookConfig &config) {
  const Key *key = config.mouse ? nullptr : FindKey(config.code);
  if (!key)
    return std::nullopt;
  std::string trigger;
  if (config.ctrl)
    trigger += "CTRL+";
  if (config.alt)
    trigger += "ALT+";
  if (config.shift)
    trigger += "SHIFT+";
  if (config.meta)
    trigger += "LOGO+";
  return trigger + key->keysym;
}

// Animama numbers buttons 1 left, 2 middle, 3 right, 4 back, 5 forward. X
// numbers the first three the same, uses 4 to 7 for the scroll wheel, and
// puts back and forward at 8 and 9. Zero means "not a button to bind".
inline int AnimamaMouseButton(int x_button) {
  if (x_button >= 1 && x_button <= 3)
    return x_button;
  if (x_button == 8 || x_button == 9)
    return x_button - 4;
  return 0;
}

struct Modifiers {
  bool ctrl = false;
  bool alt = false;
  bool shift = false;
  bool meta = false;
};

// X's modifier mask bits: Shift 1, Control 4, Mod1 (Alt) 8, Mod4 (Super) 64.
// Lock, Num Lock and the AltGr level are not binding modifiers.
inline Modifiers ModifiersFromMask(unsigned mask) {
  return Modifiers{(mask & 4u) != 0, (mask & 8u) != 0, (mask & 1u) != 0,
                   (mask & 64u) != 0};
}

enum class Transition { kNone, kDown, kUp };

// Follows one binding through raw press and release events. A press counts
// only while the held modifiers equal the binding's exactly; a release counts
// whenever the binding is down, so a modifier let go first cannot strand it.
class HoldMatcher {
 public:
  explicit HoldMatcher(HookConfig config)
      : config_(std::move(config)),
        key_(config_.mouse ? std::nullopt : XKeyCode(config_.code)) {}

  // A keyboard binding must name a key this table knows, and a mouse binding
  // one of the five buttons X can report as buttons. Anything else would
  // start and then never fire.
  bool Valid() const {
    return config_.mouse ? config_.button >= 1 && config_.button <= 5
                         : key_.has_value();
  }
  bool Down() const { return down_; }

  // `modifiers` is asked only for a press of the bound key or button.
  Transition OnKey(int x_keycode, bool press,
                   const std::function<Modifiers()> &modifiers) {
    if (config_.mouse || !key_ || x_keycode != *key_)
      return Transition::kNone;
    return Apply(press, modifiers);
  }

  Transition OnButton(int x_button, bool press,
                      const std::function<Modifiers()> &modifiers) {
    if (!config_.mouse || !Valid() ||
        AnimamaMouseButton(x_button) != config_.button)
      return Transition::kNone;
    return Apply(press, modifiers);
  }

  // The hook lost its view of the input: report a release if one is owed.
  Transition Reset() {
    if (!down_)
      return Transition::kNone;
    down_ = false;
    return Transition::kUp;
  }

 private:
  Transition Apply(bool press, const std::function<Modifiers()> &modifiers) {
    if (press) {
      // A repeated press while held changes nothing.
      if (down_)
        return Transition::kNone;
      const Modifiers held = modifiers();
      if (held.ctrl != config_.ctrl || held.alt != config_.alt ||
          held.shift != config_.shift || held.meta != config_.meta)
        return Transition::kNone;
      down_ = true;
      return Transition::kDown;
    }
    return Reset();
  }

  HookConfig config_;
  std::optional<int> key_;
  bool down_ = false;
};

// A Wayland session shows an X11 client only the keys pressed in X11 windows,
// so the hook is offered on an X11 session alone.
inline bool SessionIsX11(const char *session_type, const char *wayland_display,
                         const char *display) {
  const std::string type = session_type ? session_type : "";
  if (type == "wayland")
    return false;
  if (type != "x11" && wayland_display && *wayland_display)
    return false;
  return display && *display;
}

// The portal backend serves a Wayland session and nothing else. The shell
// decides the same way (`linuxSessionType`), so both agree on which backend a
// session gets.
inline bool SessionIsWayland(const char *session_type,
                             const char *wayland_display) {
  const std::string type = session_type ? session_type : "";
  if (type == "wayland")
    return true;
  return type != "x11" && wayland_display && *wayland_display;
}

} // namespace animama_linux
