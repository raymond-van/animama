#include "hook_linux_portal.h"

#include "hook_linux_keys.h"

#include <gio/gio.h>

#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

// One portal session with one shortcut, on a thread and a D-Bus connection of
// its own. Nothing here reads input: the desktop sends `Activated` and
// `Deactivated` for the one shortcut ID this file binds, and only those two
// facts leave it. The connection is private so that it can be registered,
// closed and abandoned without touching the ones Electron and GTK use.

#ifndef ANIMAMA_PORTAL_TIMEOUT_MS
// How long the portal may take to answer a call that needs no person.
#define ANIMAMA_PORTAL_TIMEOUT_MS 10000
#endif

namespace {

constexpr char kPortalName[] = "org.freedesktop.portal.Desktop";
constexpr char kPortalPath[] = "/org/freedesktop/portal/desktop";
constexpr char kShortcutsInterface[] = "org.freedesktop.portal.GlobalShortcuts";
constexpr char kRequestInterface[] = "org.freedesktop.portal.Request";
constexpr char kSessionInterface[] = "org.freedesktop.portal.Session";
constexpr char kRegistryInterface[] = "org.freedesktop.host.portal.Registry";
// The name of the application-menu entry the app can install. The portal ties
// a session to an application ID and accepts one only when it matches an
// installed desktop entry, so registration succeeds only while that entry is.
constexpr char kApplicationId[] = "com.animama.desktop";
constexpr char kShortcutId[] = "press-to-talk";
// Shown by a desktop that asks the person to confirm the binding.
constexpr char kShortcutDescription[] = "Press to talk (hold)";
constexpr char kNotAnswering[] = "The desktop portal did not answer.";
// Text from the desktop reaches the settings page and the log; keep it short.
constexpr size_t kMaxTriggerLength = 120;
constexpr size_t kMaxErrorLength = 200;

struct Portal {
  HookEventCallback emit;
  HookStateCallback report;
  std::string preferred_trigger;
  GMainContext *context = nullptr;
  GMainLoop *loop = nullptr;
  GCancellable *cancelled = nullptr;
  GDBusConnection *connection = nullptr;
  // The connection's unique name as the portal writes it into object paths.
  std::string sender;
  std::string session;
  guint response_subscription = 0;
  // Every other signal subscription, to end with the hook.
  std::vector<guint> subscriptions;
  guint name_watch = 0;
  // Whether the portal service has been seen on the bus.
  bool portal_present = false;
  // The portal knows the Registry and would not register this app's ID.
  bool registration_refused = false;
  guint timeout = 0;
  bool bound = false;
  bool down = false;
};

std::mutex portal_mutex;
std::thread portal_thread;
// Owned by the thread; the other side only quits the loop and cancels calls.
Portal *running = nullptr;

void Release(Portal *portal) {
  if (!portal->down)
    return;
  portal->down = false;
  portal->emit(false);
}

// The binding is over without having failed: nothing is bound any more.
void Unbind(Portal *portal, const char *reason) {
  Release(portal);
  portal->bound = false;
  portal->report("unavailable", reason);
}

void Fail(Portal *portal, const std::string &message) {
  Release(portal);
  portal->bound = false;
  portal->report("failed", message);
}

// The request for a binding did not get through; this runs only before the
// desktop has answered a bind. A desktop that had just refused the app's ID
// most likely wants that ID, which the person can supply by installing the
// app's desktop entry: report that, with the message for the log, in place of
// a failure.
void FailRequest(Portal *portal, const std::string &message) {
  if (!portal->registration_refused)
    return Fail(portal, message);
  portal->bound = false;
  portal->report("unregistered", message);
}

void ForgetResponse(Portal *portal);

void ClearTimeout(Portal *portal) {
  if (portal->timeout != 0) {
    GSource *source = g_main_context_find_source_by_id(portal->context,
                                                       portal->timeout);
    if (source)
      g_source_destroy(source);
    portal->timeout = 0;
  }
}

gboolean OnTimeout(gpointer data) {
  auto *portal = static_cast<Portal *>(data);
  portal->timeout = 0;
  // An answer that comes after this would bind a hook already reported dead.
  ForgetResponse(portal);
  FailRequest(portal, kNotAnswering);
  return G_SOURCE_REMOVE;
}

void StartTimeout(Portal *portal) {
  ClearTimeout(portal);
  GSource *source = g_timeout_source_new(ANIMAMA_PORTAL_TIMEOUT_MS);
  g_source_set_callback(source, OnTimeout, portal, nullptr);
  portal->timeout = g_source_attach(source, portal->context);
  g_source_unref(source);
}

// A call that returns without waiting for a person. `nullptr` is failure,
// and `failure` then says why. It is left empty only when the hook was
// stopped: a stop cancels the call at once and has nothing to report.
GVariant *Call(Portal *portal, const char *path, const char *interface,
               const char *method, GVariant *parameters,
               const GVariantType *reply, std::string *failure = nullptr) {
  GError *error = nullptr;
  GVariant *result = g_dbus_connection_call_sync(
      portal->connection, kPortalName, path, interface, method, parameters,
      reply, G_DBUS_CALL_FLAGS_NONE, ANIMAMA_PORTAL_TIMEOUT_MS,
      portal->cancelled, &error);
  if (!error)
    return result;
  if (failure && !g_cancellable_is_cancelled(portal->cancelled)) {
    if (g_error_matches(error, G_IO_ERROR, G_IO_ERROR_TIMED_OUT)) {
      *failure = kNotAnswering;
    } else {
      // The portal's own words, without GDBus's prefix naming the error.
      g_dbus_error_strip_remote_error(error);
      *failure = std::string(error->message).substr(0, kMaxErrorLength);
      // An error without a message is still an error, not a stop.
      if (failure->empty())
        *failure = "The desktop portal refused the request.";
    }
  }
  g_error_free(error);
  return nullptr;
}

std::string TriggerDescription(GVariant *shortcuts, bool *found) {
  *found = false;
  std::string description;
  if (!shortcuts)
    return description;
  GVariantIter iterator;
  g_variant_iter_init(&iterator, shortcuts);
  const char *id = nullptr;
  GVariant *properties = nullptr;
  while (g_variant_iter_loop(&iterator, "(&s@a{sv})", &id, &properties)) {
    if (std::string(id) != kShortcutId)
      continue;
    *found = true;
    const char *text = nullptr;
    if (g_variant_lookup(properties, "trigger_description", "&s", &text))
      description = std::string(text).substr(0, kMaxTriggerLength);
  }
  return description;
}

using ResponseHandler = void (*)(Portal *, guint32 code, GVariant *results);

struct PendingResponse {
  Portal *portal;
  ResponseHandler handler;
};

void OnResponse(GDBusConnection *, const char *, const char *, const char *,
                const char *, GVariant *parameters, gpointer data) {
  auto *pending = static_cast<PendingResponse *>(data);
  Portal *portal = pending->portal;
  const ResponseHandler handler = pending->handler;
  // Not an answer this file can read: keep waiting, up to the deadline.
  if (!g_variant_is_of_type(parameters, G_VARIANT_TYPE("(ua{sv})")))
    return;
  guint32 code = 2;
  GVariant *results = nullptr;
  g_variant_get(parameters, "(u@a{sv})", &code, &results);
  // A request answers once. Unsubscribing frees `pending`.
  ForgetResponse(portal);
  handler(portal, code, results);
  g_variant_unref(results);
}

// The portal names a request's object before the call that creates it, from
// the caller's name and a token, so that the answer cannot be missed.
void ExpectResponse(Portal *portal, const char *token,
                    ResponseHandler handler) {
  const std::string path = std::string(kPortalPath) + "/request/" +
                           portal->sender + "/" + token;
  portal->response_subscription = g_dbus_connection_signal_subscribe(
      portal->connection, kPortalName, kRequestInterface, "Response",
      path.c_str(), nullptr, G_DBUS_SIGNAL_FLAGS_NONE, OnResponse,
      new PendingResponse{portal, handler},
      [](gpointer data) { delete static_cast<PendingResponse *>(data); });
}

void ForgetResponse(Portal *portal) {
  if (portal->response_subscription == 0)
    return;
  g_dbus_connection_signal_unsubscribe(portal->connection,
                                       portal->response_subscription);
  portal->response_subscription = 0;
}

void OnBound(Portal *portal, guint32 code, GVariant *results) {
  if (code != 0)
    // The person dismissed the desktop's dialog, or the desktop refused.
    return Unbind(portal, "not_bound");
  GVariant *shortcuts = g_variant_lookup_value(
      results, "shortcuts", G_VARIANT_TYPE("a(sa{sv})"));
  bool found = false;
  const std::string description = TriggerDescription(shortcuts, &found);
  if (shortcuts)
    g_variant_unref(shortcuts);
  // A desktop may answer yes and bind nothing: the result is the subset it
  // bound, and some register the shortcut without a key for the person to
  // assign later. The session stays open, and `ShortcutsChanged` says when.
  if (!found)
    return Unbind(portal, "not_bound");
  portal->bound = true;
  portal->report("bound", description);
}

void OnShortcutSignal(GDBusConnection *, const char *, const char *,
                      const char *, const char *member, GVariant *parameters,
                      gpointer data) {
  auto *portal = static_cast<Portal *>(data);
  const std::string name = member;
  // Only the portal's owner can send these, but a payload of the wrong shape
  // is still ignored, not read.
  if (name == "ShortcutsChanged") {
    if (!g_variant_is_of_type(parameters, G_VARIANT_TYPE("(oa(sa{sv}))")))
      return;
    const char *session = nullptr;
    GVariant *shortcuts = nullptr;
    g_variant_get(parameters, "(&o@a(sa{sv}))", &session, &shortcuts);
    if (!portal->session.empty() && portal->session == session) {
      bool found = false;
      const std::string description = TriggerDescription(shortcuts, &found);
      if (found) {
        // Rebound, or bound for the first time after an empty answer.
        portal->bound = true;
        portal->report("bound", description);
      } else if (portal->bound) {
        Unbind(portal, "not_bound");
      }
    }
    g_variant_unref(shortcuts);
    return;
  }
  if (!g_variant_is_of_type(parameters, G_VARIANT_TYPE("(osta{sv})")))
    return;
  const char *session = nullptr;
  const char *id = nullptr;
  guint64 timestamp = 0;
  GVariant *options = nullptr;
  g_variant_get(parameters, "(&o&st@a{sv})", &session, &id, &timestamp,
                &options);
  const bool ours = portal->bound && portal->session == session &&
                    std::string(id) == kShortcutId;
  g_variant_unref(options);
  if (!ours)
    return;
  if (name == "Activated") {
    // A repeated press while held changes nothing.
    if (!portal->down) {
      portal->down = true;
      portal->emit(true);
    }
  } else {
    Release(portal);
  }
}

void OnSessionClosed(GDBusConnection *, const char *, const char *,
                     const char *, const char *, GVariant *, gpointer data) {
  auto *portal = static_cast<Portal *>(data);
  portal->session.clear();
  Unbind(portal, "not_bound");
}

void OnSessionCreated(Portal *portal, guint32 code, GVariant *results) {
  ClearTimeout(portal);
  if (code != 0)
    // The desktop will not give this app a shortcut session.
    return Unbind(portal, "not_bound");
  const char *session = nullptr;
  // The portal documents this object path as, in fact, a string.
  if (!(g_variant_lookup(results, "session_handle", "&s", &session) ||
        g_variant_lookup(results, "session_handle", "&o", &session)) ||
      !g_variant_is_object_path(session))
    return FailRequest(portal,
                       "The desktop portal did not open a shortcut session.");
  portal->session = session;
  portal->subscriptions.push_back(g_dbus_connection_signal_subscribe(
      portal->connection, kPortalName, kSessionInterface, "Closed", session,
      nullptr, G_DBUS_SIGNAL_FLAGS_NONE, OnSessionClosed, portal, nullptr));

  ExpectResponse(portal, "animama_bind", OnBound);
  GVariantBuilder shortcut;
  g_variant_builder_init(&shortcut, G_VARIANT_TYPE("a{sv}"));
  g_variant_builder_add(&shortcut, "{sv}", "description",
                        g_variant_new_string(kShortcutDescription));
  g_variant_builder_add(
      &shortcut, "{sv}", "preferred_trigger",
      g_variant_new_string(portal->preferred_trigger.c_str()));
  GVariantBuilder shortcuts;
  g_variant_builder_init(&shortcuts, G_VARIANT_TYPE("a(sa{sv})"));
  g_variant_builder_add(&shortcuts, "(sa{sv})", kShortcutId, &shortcut);
  GVariantBuilder options;
  g_variant_builder_init(&options, G_VARIANT_TYPE("a{sv}"));
  g_variant_builder_add(&options, "{sv}", "handle_token",
                        g_variant_new_string("animama_bind"));
  // No window to place the desktop's dialog over: the binding belongs to the
  // app, not to one of its windows. The answer may wait on the person, so it
  // has no timeout; only the call itself does.
  std::string failure;
  GVariant *reply = Call(
      portal, kPortalPath, kShortcutsInterface, "BindShortcuts",
      g_variant_new("(oa(sa{sv})sa{sv})", session, &shortcuts, "", &options),
      G_VARIANT_TYPE("(o)"), &failure);
  if (!reply) {
    // No request exists, so nothing may arrive as its answer.
    ForgetResponse(portal);
    if (!failure.empty())
      FailRequest(portal, failure);
    return;
  }
  g_variant_unref(reply);
}

void OnConnectionClosed(GDBusConnection *, gboolean, GError *, gpointer data) {
  auto *portal = static_cast<Portal *>(data);
  ClearTimeout(portal);
  portal->session.clear();
  portal->response_subscription = 0;
  // The portal went with the bus. When the bus is cut off, this keeps its
  // loss from being reported a second time; a bus shutting down in order
  // announces the portal's departure first, and then both are reported.
  portal->portal_present = false;
  Fail(portal, "The connection to the desktop portal was lost.");
}

void OnPortalAppeared(GDBusConnection *, const char *, const char *,
                      gpointer data) {
  static_cast<Portal *>(data)->portal_present = true;
}

// The portal service left the bus: it crashed, was upgraded or was restarted.
// Its sessions died with it, so a held key would never be released and the
// binding is gone, whatever a new portal instance later offers.
void OnPortalVanished(GDBusConnection *, const char *, gpointer data) {
  auto *portal = static_cast<Portal *>(data);
  if (!portal->portal_present)
    return;
  portal->portal_present = false;
  ClearTimeout(portal);
  ForgetResponse(portal);
  portal->session.clear();
  Unbind(portal, "not_bound");
}

// Returns false when there is nothing to wait for: the portal is absent, a
// call failed, or the hook was stopped.
bool Begin(Portal *portal) {
  gchar *address = g_dbus_address_get_for_bus_sync(G_BUS_TYPE_SESSION,
                                                   portal->cancelled, nullptr);
  if (address) {
    portal->connection = g_dbus_connection_new_for_address_sync(
        address,
        static_cast<GDBusConnectionFlags>(
            G_DBUS_CONNECTION_FLAGS_AUTHENTICATION_CLIENT |
            G_DBUS_CONNECTION_FLAGS_MESSAGE_BUS_CONNECTION),
        nullptr, portal->cancelled, nullptr);
    g_free(address);
  }
  if (!portal->connection) {
    // No session bus means no portal either.
    if (!g_cancellable_is_cancelled(portal->cancelled))
      portal->report("unavailable", "no_portal");
    return false;
  }
  // GLib would otherwise end the whole process when a bus connection closes.
  g_dbus_connection_set_exit_on_close(portal->connection, FALSE);
  g_signal_connect(portal->connection, "closed",
                   G_CALLBACK(OnConnectionClosed), portal);
  // ":1.42" appears in the portal's object paths as "1_42".
  const char *unique = g_dbus_connection_get_unique_name(portal->connection);
  for (const char *letter = unique ? unique + 1 : ""; *letter; ++letter)
    portal->sender += *letter == '.' ? '_' : *letter;

  // Registration has to precede every other portal call on this connection.
  // It fails on a portal too old to know it and while no desktop entry
  // carries this ID; the desktop then identifies the app as best it can. A
  // refusal is remembered, because some desktops bind nothing for an app
  // they cannot identify.
  GVariantBuilder registration;
  g_variant_builder_init(&registration, G_VARIANT_TYPE("a{sv}"));
  GError *refusal = nullptr;
  GVariant *registered = g_dbus_connection_call_sync(
      portal->connection, kPortalName, kPortalPath, kRegistryInterface,
      "Register", g_variant_new("(sa{sv})", kApplicationId, &registration),
      nullptr, G_DBUS_CALL_FLAGS_NONE, ANIMAMA_PORTAL_TIMEOUT_MS,
      portal->cancelled, &refusal);
  if (registered) {
    g_variant_unref(registered);
  } else {
    portal->registration_refused =
        !g_cancellable_is_cancelled(portal->cancelled) &&
        !g_error_matches(refusal, G_DBUS_ERROR, G_DBUS_ERROR_UNKNOWN_METHOD) &&
        !g_error_matches(refusal, G_DBUS_ERROR,
                         G_DBUS_ERROR_UNKNOWN_INTERFACE) &&
        !g_error_matches(refusal, G_DBUS_ERROR, G_DBUS_ERROR_UNKNOWN_OBJECT) &&
        !g_error_matches(refusal, G_DBUS_ERROR, G_DBUS_ERROR_SERVICE_UNKNOWN);
    g_error_free(refusal);
  }

  GVariant *version = Call(
      portal, kPortalPath, "org.freedesktop.DBus.Properties", "Get",
      g_variant_new("(ss)", kShortcutsInterface, "version"),
      G_VARIANT_TYPE("(v)"));
  if (!version) {
    // No portal service, or a desktop whose portal has no global shortcuts.
    if (!g_cancellable_is_cancelled(portal->cancelled))
      portal->report("unavailable", "no_portal");
    return false;
  }
  g_variant_unref(version);

  portal->name_watch = g_bus_watch_name_on_connection(
      portal->connection, kPortalName, G_BUS_NAME_WATCHER_FLAGS_NONE,
      OnPortalAppeared, OnPortalVanished, portal, nullptr);
  for (const char *member : {"Activated", "Deactivated", "ShortcutsChanged"})
    portal->subscriptions.push_back(g_dbus_connection_signal_subscribe(
        portal->connection, kPortalName, kShortcutsInterface, member,
        kPortalPath, nullptr, G_DBUS_SIGNAL_FLAGS_NONE, OnShortcutSignal,
        portal, nullptr));

  ExpectResponse(portal, "animama_session", OnSessionCreated);
  GVariantBuilder options;
  g_variant_builder_init(&options, G_VARIANT_TYPE("a{sv}"));
  g_variant_builder_add(&options, "{sv}", "handle_token",
                        g_variant_new_string("animama_session"));
  g_variant_builder_add(&options, "{sv}", "session_handle_token",
                        g_variant_new_string("animama_press_to_talk"));
  std::string failure;
  GVariant *reply = Call(portal, kPortalPath, kShortcutsInterface,
                         "CreateSession", g_variant_new("(a{sv})", &options),
                         G_VARIANT_TYPE("(o)"), &failure);
  if (!reply) {
    ForgetResponse(portal);
    if (!failure.empty())
      FailRequest(portal, failure);
    return false;
  }
  g_variant_unref(reply);
  StartTimeout(portal);
  return true;
}

void RunPortal(Portal *portal) {
  // Signals and timeouts for this connection are delivered to this thread.
  g_main_context_push_thread_default(portal->context);
  if (Begin(portal) && !g_cancellable_is_cancelled(portal->cancelled))
    g_main_loop_run(portal->loop);

  // Fail closed: never leave a microphone hold active behind a dead hook.
  Release(portal);
  // Nothing reports from here on.
  portal->emit = [](bool) {};
  portal->report = [](const std::string &, const std::string &) {};
  ClearTimeout(portal);
  if (portal->connection) {
    g_signal_handlers_disconnect_by_data(portal->connection, portal);
    if (portal->name_watch != 0)
      g_bus_unwatch_name(portal->name_watch);
    ForgetResponse(portal);
    for (const guint subscription : portal->subscriptions)
      g_dbus_connection_signal_unsubscribe(portal->connection, subscription);
    if (!portal->session.empty() &&
        !g_dbus_connection_is_closed(portal->connection)) {
      // Tell the desktop the binding is gone, without waiting to hear back:
      // the app may be quitting, and the portal ends a session anyway when
      // its client leaves the bus.
      g_dbus_connection_call(portal->connection, kPortalName,
                             portal->session.c_str(), kSessionInterface,
                             "Close", nullptr, nullptr,
                             G_DBUS_CALL_FLAGS_NO_AUTO_START, -1, nullptr,
                             nullptr, nullptr);
      g_dbus_connection_flush_sync(portal->connection, nullptr, nullptr);
    }
    g_dbus_connection_close_sync(portal->connection, nullptr, nullptr);
    g_object_unref(portal->connection);
    portal->connection = nullptr;
    // Closing and unsubscribing leave their last notices queued on this
    // context, and those hold the connection. Run them, or every stop would
    // keep a connection and its descriptors.
    while (g_main_context_iteration(portal->context, FALSE)) {
    }
  }
  g_main_context_pop_thread_default(portal->context);
}

gboolean QuitLoop(gpointer loop) {
  g_main_loop_quit(static_cast<GMainLoop *>(loop));
  return G_SOURCE_REMOVE;
}

} // namespace

bool PortalStartHook(const HookConfig &config, HookEventCallback emit,
                     HookStateCallback report, std::string *error) {
  if (config.mouse) {
    *error = "A Wayland desktop binds keyboard keys only for Press to talk.";
    return false;
  }
  const auto trigger = animama_linux::PortalTrigger(config);
  if (!trigger) {
    *error = "The selected keyboard key is not supported on Linux.";
    return false;
  }
  PortalStopHook();
  auto *portal = new Portal;
  portal->emit = std::move(emit);
  if (report)
    portal->report = std::move(report);
  else
    portal->report = [](const std::string &, const std::string &) {};
  portal->preferred_trigger = *trigger;
  portal->context = g_main_context_new();
  portal->loop = g_main_loop_new(portal->context, FALSE);
  portal->cancelled = g_cancellable_new();
  std::scoped_lock lock(portal_mutex);
  running = portal;
  portal_thread = std::thread(RunPortal, portal);
  return true;
}

void PortalStopHook() {
  Portal *portal = nullptr;
  {
    std::scoped_lock lock(portal_mutex);
    portal = running;
    running = nullptr;
  }
  if (!portal)
    return;
  // End a call in progress, and the loop once it runs. The quit is a source
  // on the loop's own context, so it cannot be lost by arriving early.
  g_cancellable_cancel(portal->cancelled);
  GSource *quit = g_idle_source_new();
  g_source_set_callback(quit, QuitLoop, portal->loop, nullptr);
  g_source_attach(quit, portal->context);
  g_source_unref(quit);
  if (portal_thread.joinable())
    portal_thread.join();
  g_object_unref(portal->cancelled);
  g_main_loop_unref(portal->loop);
  g_main_context_unref(portal->context);
  delete portal;
}
