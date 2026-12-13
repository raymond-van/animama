#pragma once

// The Wayland backend of the Linux hook. A Wayland session gives an app no
// view of keys pressed elsewhere, so the desktop's own shortcut service binds
// one key and tells the app when it goes down and up: the XDG Desktop Portal's
// GlobalShortcuts interface. The desktop decides the key, may ask the person
// first, and answers in its own time, so this backend also reports a state.

#include <functional>
#include <string>

#include "platform_hook.h"

// `state` is "bound" (detail: the desktop's description of the key, possibly
// empty), "unavailable" (detail: "no_portal" or "not_bound"), "unregistered"
// (the desktop refused the app's ID and the request then failed; detail: the
// failure's message) or "failed" (detail: a message). Called on the backend's
// thread.
using HookStateCallback =
    std::function<void(const std::string &state, const std::string &detail)>;

// Where the next portal binding reports its state. The addon sets it before
// each start; the X11 backend never calls it.
void LinuxSetHookStateCallback(HookStateCallback callback);

// Starts the binding and returns at once: `true` means the desktop is being
// asked, and the answer arrives through `report`. `false` means the binding
// cannot be asked for at all (a mouse button, or a key with no portal name).
bool PortalStartHook(const HookConfig &config, HookEventCallback emit,
                     HookStateCallback report, std::string *error);

// Ends the session and returns without waiting for the portal, whether the
// handshake is still under way or a session is live.
void PortalStopHook();
