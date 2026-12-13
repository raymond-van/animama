// The Wayland backend against a fake desktop portal. A private session bus is
// started for the test, a fake `org.freedesktop.portal.Desktop` answers on
// it, and the real client in hook_linux_portal.cc is driven through each way
// a desktop can answer. No real portal, compositor or input is involved.
#include "../src/hook_linux_portal.h"

#include <gio/gio.h>

#include <chrono>
#include <cstdlib>
#include <filesystem>
#include <iostream>
#include <mutex>
#include <optional>
#include <string>
#include <vector>

namespace {

constexpr char kPortalPath[] = "/org/freedesktop/portal/desktop";
constexpr char kShortcuts[] = "org.freedesktop.portal.GlobalShortcuts";
constexpr char kShortcutId[] = "press-to-talk";

constexpr char kInterfaces[] = R"xml(<node>
  <interface name="org.freedesktop.portal.GlobalShortcuts">
    <method name="CreateSession">
      <arg type="a{sv}" direction="in"/><arg type="o" direction="out"/>
    </method>
    <method name="BindShortcuts">
      <arg type="o" direction="in"/><arg type="a(sa{sv})" direction="in"/>
      <arg type="s" direction="in"/><arg type="a{sv}" direction="in"/>
      <arg type="o" direction="out"/>
    </method>
    <property name="version" type="u" access="read"/>
  </interface>
  <interface name="org.freedesktop.host.portal.Registry">
    <method name="Register">
      <arg type="s" direction="in"/><arg type="a{sv}" direction="in"/>
    </method>
  </interface>
  <interface name="org.freedesktop.portal.Session">
    <method name="Close"/>
  </interface>
</node>)xml";

unsigned assertions = 0;

void Require(bool condition, const std::string &message) {
  ++assertions;
  if (!condition) {
    std::cerr << "FAIL: " << message << '\n';
    // Leave at once: an ordinary exit would run static destructors while the
    // client's thread is still joinable, and abort instead of failing.
    std::_Exit(1);
  }
}

// What the client told its owner, in order, from the client's thread.
std::mutex seen_mutex;
std::vector<std::string> seen;

void See(const std::string &event) {
  {
    std::scoped_lock lock(seen_mutex);
    seen.push_back(event);
  }
  g_main_context_wakeup(nullptr);
}

std::string Seen() {
  std::scoped_lock lock(seen_mutex);
  std::string joined;
  for (const std::string &event : seen)
    joined += (joined.empty() ? "" : " | ") + event;
  return joined;
}

bool Saw(const std::string &event) {
  std::scoped_lock lock(seen_mutex);
  for (const std::string &entry : seen)
    if (entry == event)
      return true;
  return false;
}

// Run the fake portal's side of the conversation until `done`, or give up.
template <typename Predicate> bool WaitFor(Predicate done, int milliseconds) {
  const auto deadline = std::chrono::steady_clock::now() +
                        std::chrono::milliseconds(milliseconds);
  while (!done()) {
    if (std::chrono::steady_clock::now() >= deadline)
      return false;
    g_main_context_iteration(nullptr, FALSE);
    g_usleep(1000);
  }
  return true;
}

void Settle(int milliseconds) {
  WaitFor([] { return false; }, milliseconds);
}

struct FakePortal {
  // How this desktop behaves.
  bool owns_name = true;
  bool offers_shortcuts = true;
  bool offers_registry = true;
  bool refuses_registration = false;
  // Takes the CreateSession call and never returns from it.
  bool hangs_session_call = false;
  bool answers_session = true;
  guint32 session_code = 0;
  // Answers with this in place of the session's object path.
  std::string session_handle;
  // Refuses the BindShortcuts call itself, with this D-Bus error message.
  std::optional<std::string> bind_error;
  guint32 bind_code = 0;
  // Whether a successful bind lists the shortcut it was asked for.
  bool lists_shortcut = true;
  std::string trigger_description = "Ctrl+`";

  // What the client asked of it.
  std::string registered;
  std::string preferred_trigger;
  std::string description;
  std::string client;
  std::string session;
  std::string session_request;
  std::string bind_request;
  GDBusMethodInvocation *held = nullptr;
  int sessions = 0;
  int binds = 0;
  bool session_closed = false;

  GDBusConnection *connection = nullptr;
  GDBusNodeInfo *node = nullptr;
};

std::string PathPart(const char *unique_name) {
  std::string part;
  for (const char *letter = unique_name + 1; *letter; ++letter)
    part += *letter == '.' ? '_' : *letter;
  return part;
}

void Respond(FakePortal *fake, const std::string &request, guint32 code,
             GVariant *results) {
  g_dbus_connection_emit_signal(
      fake->connection, fake->client.c_str(), request.c_str(),
      "org.freedesktop.portal.Request", "Response",
      g_variant_new("(u@a{sv})", code, results), nullptr);
}

GVariant *SessionResults(const FakePortal *fake) {
  GVariantBuilder results;
  g_variant_builder_init(&results, G_VARIANT_TYPE("a{sv}"));
  g_variant_builder_add(
      &results, "{sv}", "session_handle",
      g_variant_new_string(fake->session_handle.empty()
                               ? fake->session.c_str()
                               : fake->session_handle.c_str()));
  return g_variant_builder_end(&results);
}

GVariant *Shortcuts(const std::string &trigger_description, bool present) {
  GVariantBuilder shortcuts;
  g_variant_builder_init(&shortcuts, G_VARIANT_TYPE("a(sa{sv})"));
  if (present) {
    GVariantBuilder properties;
    g_variant_builder_init(&properties, G_VARIANT_TYPE("a{sv}"));
    g_variant_builder_add(&properties, "{sv}", "description",
                          g_variant_new_string("Press to talk (hold)"));
    g_variant_builder_add(&properties, "{sv}", "trigger_description",
                          g_variant_new_string(trigger_description.c_str()));
    g_variant_builder_add(&shortcuts, "(sa{sv})", kShortcutId, &properties);
  }
  return g_variant_builder_end(&shortcuts);
}

void OnCall(GDBusConnection *connection, const char *sender, const char *,
            const char *, const char *method, GVariant *parameters,
            GDBusMethodInvocation *invocation, gpointer data);

const GDBusInterfaceVTable kCalls = {
    OnCall,
    [](GDBusConnection *, const char *, const char *, const char *,
       const char *, GError **, gpointer) -> GVariant * {
      return g_variant_new_uint32(2);
    },
    nullptr,
    {nullptr},
};

void OnCall(GDBusConnection *connection, const char *sender, const char *,
            const char *, const char *method, GVariant *parameters,
            GDBusMethodInvocation *invocation, gpointer data) {
  auto *fake = static_cast<FakePortal *>(data);
  const std::string name = method;
  fake->client = sender;
  if (name == "Register") {
    const char *id = nullptr;
    g_variant_get_child(parameters, 0, "&s", &id);
    fake->registered = id;
    if (fake->refuses_registration)
      g_dbus_method_invocation_return_dbus_error(
          invocation, "org.freedesktop.DBus.Error.Failed",
          "No desktop entry carries this application ID.");
    else
      g_dbus_method_invocation_return_value(invocation, nullptr);
  } else if (name == "CreateSession") {
    GVariant *options = g_variant_get_child_value(parameters, 0);
    const char *token = "";
    const char *session_token = "";
    g_variant_lookup(options, "handle_token", "&s", &token);
    g_variant_lookup(options, "session_handle_token", "&s", &session_token);
    const std::string part = PathPart(sender);
    fake->session_request =
        std::string(kPortalPath) + "/request/" + part + "/" + token;
    fake->session =
        std::string(kPortalPath) + "/session/" + part + "/" + session_token;
    ++fake->sessions;
    g_variant_unref(options);
    g_dbus_connection_register_object(
        connection, fake->session.c_str(), fake->node->interfaces[2], &kCalls,
        fake, nullptr, nullptr);
    if (fake->hangs_session_call) {
      fake->held = invocation;
      return;
    }
    g_dbus_method_invocation_return_value(
        invocation, g_variant_new("(o)", fake->session_request.c_str()));
    if (fake->answers_session)
      Respond(fake, fake->session_request, fake->session_code,
              SessionResults(fake));
  } else if (name == "BindShortcuts") {
    GVariant *shortcuts = g_variant_get_child_value(parameters, 1);
    GVariant *options = g_variant_get_child_value(parameters, 3);
    const char *id = nullptr;
    GVariant *properties = nullptr;
    g_variant_get_child(shortcuts, 0, "(&s@a{sv})", &id, &properties);
    const char *text = "";
    if (g_variant_lookup(properties, "preferred_trigger", "&s", &text))
      fake->preferred_trigger = text;
    if (g_variant_lookup(properties, "description", "&s", &text))
      fake->description = text;
    const char *token = "";
    g_variant_lookup(options, "handle_token", "&s", &token);
    const std::string request = std::string(kPortalPath) + "/request/" +
                                PathPart(sender) + "/" + token;
    fake->bind_request = request;
    ++fake->binds;
    g_variant_unref(properties);
    g_variant_unref(options);
    g_variant_unref(shortcuts);
    if (fake->bind_error) {
      g_dbus_method_invocation_return_dbus_error(
          invocation, "org.freedesktop.DBus.Error.AccessDenied",
          fake->bind_error->c_str());
      return;
    }
    g_dbus_method_invocation_return_value(
        invocation, g_variant_new("(o)", request.c_str()));
    GVariantBuilder results;
    g_variant_builder_init(&results, G_VARIANT_TYPE("a{sv}"));
    if (fake->bind_code == 0)
      g_variant_builder_add(
          &results, "{sv}", "shortcuts",
          Shortcuts(fake->trigger_description, fake->lists_shortcut));
    Respond(fake, request, fake->bind_code, g_variant_builder_end(&results));
  } else if (name == "Close") {
    fake->session_closed = true;
    g_dbus_method_invocation_return_value(invocation, nullptr);
  }
}

void StartFake(FakePortal *fake, const char *address) {
  GError *error = nullptr;
  fake->connection = g_dbus_connection_new_for_address_sync(
      address,
      static_cast<GDBusConnectionFlags>(
          G_DBUS_CONNECTION_FLAGS_AUTHENTICATION_CLIENT |
          G_DBUS_CONNECTION_FLAGS_MESSAGE_BUS_CONNECTION),
      nullptr, nullptr, &error);
  Require(fake->connection != nullptr, "the fake portal reaches the test bus");
  fake->node = g_dbus_node_info_new_for_xml(kInterfaces, &error);
  Require(fake->node != nullptr, "the fake portal's interfaces parse");
  // interfaces[0] is GlobalShortcuts, [1] the Registry, [2] the Session.
  if (fake->offers_shortcuts)
    g_dbus_connection_register_object(fake->connection, kPortalPath,
                                      fake->node->interfaces[0], &kCalls, fake,
                                      nullptr, nullptr);
  if (fake->offers_registry)
    g_dbus_connection_register_object(fake->connection, kPortalPath,
                                      fake->node->interfaces[1], &kCalls, fake,
                                      nullptr, nullptr);
  if (!fake->owns_name)
    return;
  GVariant *owned = g_dbus_connection_call_sync(
      fake->connection, "org.freedesktop.DBus", "/org/freedesktop/DBus",
      "org.freedesktop.DBus", "RequestName",
      g_variant_new("(su)", "org.freedesktop.portal.Desktop", 0u),
      G_VARIANT_TYPE("(u)"), G_DBUS_CALL_FLAGS_NONE, -1, nullptr, &error);
  Require(owned != nullptr, "the fake portal takes the portal's name");
  g_variant_unref(owned);
}

void Forget() {
  std::scoped_lock lock(seen_mutex);
  seen.clear();
}

void StopFake(FakePortal *fake) {
  PortalStopHook();
  // The client's last call is still on its way: answer it, and anything else
  // queued for this fake, before the fake goes out of scope.
  Settle(50);
  if (fake->held)
    g_dbus_method_invocation_return_dbus_error(
        fake->held, "org.freedesktop.DBus.Error.Failed", "The test is over.");
  g_dbus_connection_close_sync(fake->connection, nullptr, nullptr);
  g_object_unref(fake->connection);
  while (g_main_context_iteration(nullptr, FALSE)) {
  }
  g_dbus_node_info_unref(fake->node);
  Forget();
}

void ChangeShortcuts(FakePortal *fake, const std::string &session,
                     const std::string &trigger_description, bool present) {
  g_dbus_connection_emit_signal(
      fake->connection, fake->client.c_str(), kPortalPath, kShortcuts,
      "ShortcutsChanged",
      g_variant_new("(o@a(sa{sv}))", session.c_str(),
                    Shortcuts(trigger_description, present)),
      nullptr);
}

long OpenDescriptors() {
  long count = 0;
  for (const auto &entry :
       std::filesystem::directory_iterator("/proc/self/fd")) {
    (void)entry;
    ++count;
  }
  return count;
}

template <typename Action> long Milliseconds(Action action) {
  const auto before = std::chrono::steady_clock::now();
  action();
  return std::chrono::duration_cast<std::chrono::milliseconds>(
             std::chrono::steady_clock::now() - before)
      .count();
}

void Signal(FakePortal *fake, const char *member, const std::string &session,
            const char *id) {
  GVariantBuilder options;
  g_variant_builder_init(&options, G_VARIANT_TYPE("a{sv}"));
  g_dbus_connection_emit_signal(
      fake->connection, fake->client.c_str(), kPortalPath, kShortcuts, member,
      g_variant_new("(osta{sv})", session.c_str(), id, guint64{1}, &options),
      nullptr);
}

HookConfig Binding(const std::string &code, bool ctrl) {
  HookConfig config;
  config.code = code;
  config.ctrl = ctrl;
  return config;
}

void Start(const HookConfig &config) {
  std::string error;
  const bool started = PortalStartHook(
      config, [](bool down) { See(down ? "down" : "up"); },
      [](const std::string &state, const std::string &detail) {
        See(state + ":" + detail);
      },
      &error);
  Require(started, "the binding is asked for: " + error);
}

void Expect(const std::string &event, const std::string &when) {
  Require(WaitFor([&event] { return Saw(event); }, 3000),
          when + ": expected \"" + event + "\", saw \"" + Seen() + "\"");
}

} // namespace

int main() {
  GTestDBus *bus = g_test_dbus_new(G_TEST_DBUS_NONE);
  // Starts a private dbus-daemon and points the session bus variable at it.
  g_test_dbus_up(bus);
  const char *address = g_test_dbus_get_bus_address(bus);

  {
    // A desktop that binds the key and names it.
    FakePortal fake;
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Expect("bound:Ctrl+`", "a bind the desktop accepts");
    Require(fake.registered == "com.animama.desktop",
            "the app registers its ID before anything else");
    Require(fake.preferred_trigger == "CTRL+grave",
            "the recorded key is offered as the preferred trigger, got " +
                fake.preferred_trigger);
    Require(fake.description == "Press to talk (hold)",
            "the shortcut carries a description for the desktop's dialog");
    Require(fake.sessions == 1 && fake.binds == 1, "one session, bound once");

    Signal(&fake, "Activated", fake.session, kShortcutId);
    Expect("down", "the key pressed");
    // A desktop may repeat the press while the key is held.
    Signal(&fake, "Activated", fake.session, kShortcutId);
    Signal(&fake, "Deactivated", fake.session, kShortcutId);
    Expect("up", "the key released");
    Require(Seen() == "bound:Ctrl+` | down | up",
            "one down and one up for a held key, saw " + Seen());

    // Another shortcut, or another session's, is not this binding.
    Signal(&fake, "Activated", fake.session, "something-else");
    Signal(&fake, "Activated", fake.session + "x", kShortcutId);
    Signal(&fake, "Deactivated", fake.session, kShortcutId);
    Settle(150);
    Require(Seen() == "bound:Ctrl+` | down | up",
            "other shortcuts and sessions are ignored, saw " + Seen());

    // The desktop rebinds the key in its own settings.
    // Another session's change is not this binding's.
    ChangeShortcuts(&fake, fake.session + "x", "F12", true);
    ChangeShortcuts(&fake, fake.session, "F9", true);
    Expect("bound:F9", "the desktop changes the key");
    Require(!Saw("bound:F12"), "another session's change is ignored");

    // The deadline was for the session's creation; a binding that outlives
    // it must stay bound.
    Settle(ANIMAMA_PORTAL_TIMEOUT_MS + 200);
    Require(Seen().find("failed") == std::string::npos,
            "a bound session outlives the handshake's deadline, saw " +
                Seen());

    // Stopping while held releases the hold and closes the session, without
    // waiting for the portal to acknowledge: the app may be quitting.
    Signal(&fake, "Activated", fake.session, kShortcutId);
    Require(WaitFor([] { return Seen().ends_with("| down"); }, 3000),
            "held again before the stop, saw " + Seen());
    const long stop = Milliseconds([] { PortalStopHook(); });
    Require(stop < 250, "a stop with a live session does not wait for the "
                        "portal, took " + std::to_string(stop) + " ms");
    Require(Seen().ends_with("| down | up"),
            "a stop releases a held binding, saw " + Seen());
    Require(WaitFor([&fake] { return fake.session_closed; }, 3000),
            "a stop closes the portal session");
    StopFake(&fake);
  }

  {
    // A desktop that binds the key in its own configuration names none.
    FakePortal fake;
    fake.trigger_description = "";
    StartFake(&fake, address);
    Start(Binding("F8", false));
    Expect("bound:", "a bind without a description");
    Require(fake.preferred_trigger == "F8", "a bare key is offered as it is");
    StopFake(&fake);
  }

  {
    // The person dismisses the desktop's dialog.
    FakePortal fake;
    fake.bind_code = 1;
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Expect("unavailable:not_bound", "a bind the person declines");
    Signal(&fake, "Activated", fake.session, kShortcutId);
    Settle(150);
    Require(Seen() == "unavailable:not_bound",
            "nothing fires for a binding that was declined, saw " + Seen());
    StopFake(&fake);
  }

  {
    // The desktop withdraws a binding it had made: by removing the shortcut,
    // or by closing the session.
    FakePortal fake;
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Expect("bound:Ctrl+`", "bound before it is withdrawn");
    Signal(&fake, "Activated", fake.session, kShortcutId);
    Expect("down", "held before it is withdrawn");
    ChangeShortcuts(&fake, fake.session, "", false);
    Expect("unavailable:not_bound", "the shortcut removed by the desktop");
    Require(Seen() == "bound:Ctrl+` | down | up | unavailable:not_bound",
            "a withdrawn binding releases its hold first, saw " + Seen());
    StopFake(&fake);
  }

  {
    FakePortal fake;
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Expect("bound:Ctrl+`", "bound before the session closes");
    GVariantBuilder details;
    g_variant_builder_init(&details, G_VARIANT_TYPE("a{sv}"));
    g_dbus_connection_emit_signal(
        fake.connection, fake.client.c_str(), fake.session.c_str(),
        "org.freedesktop.portal.Session", "Closed",
        g_variant_new("(a{sv})", &details), nullptr);
    Expect("unavailable:not_bound", "the session closed by the desktop");
    StopFake(&fake);
  }

  {
    // A desktop whose portal has no global shortcuts.
    FakePortal fake;
    fake.offers_shortcuts = false;
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Expect("unavailable:no_portal", "a portal without the interface");
    Require(fake.sessions == 0, "no session is asked of such a portal");
    StopFake(&fake);
  }

  {
    // No portal service at all.
    FakePortal fake;
    fake.owns_name = false;
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Expect("unavailable:no_portal", "no portal on the bus");
    StopFake(&fake);
  }

  {
    // A portal that takes the call and never answers it.
    FakePortal fake;
    fake.answers_session = false;
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Expect("failed:The desktop portal did not answer.", "a silent portal");
    // An answer after the deadline must not bind a hook reported as failed.
    Respond(&fake, fake.session_request, 0, SessionResults(&fake));
    Settle(200);
    Require(fake.binds == 0 && Seen() ==
                                   "failed:The desktop portal did not answer.",
            "a late answer is ignored, saw " + Seen());
    StopFake(&fake);
  }

  {
    // Stopping in the middle of the handshake returns at once and reports
    // nothing more: the app may be quitting.
    FakePortal fake;
    fake.answers_session = false;
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Require(WaitFor([&fake] { return fake.sessions == 1; }, 3000),
            "the session was asked for");
    const long stop = Milliseconds([] { PortalStopHook(); });
    Require(stop < 250, "a stop does not wait for the portal's answer, took " +
                            std::to_string(stop) + " ms");
    Settle(ANIMAMA_PORTAL_TIMEOUT_MS + 200);
    Require(Seen().empty(), "a stopped hook reports nothing, saw " + Seen());
    StopFake(&fake);
  }

  {
    // A desktop that answers yes and binds nothing: it registered the
    // shortcut without a key, for the person to assign in its settings.
    FakePortal fake;
    fake.lists_shortcut = false;
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Expect("unavailable:not_bound", "a bind that lists no shortcut");
    Signal(&fake, "Activated", fake.session, kShortcutId);
    Settle(150);
    Require(Seen() == "unavailable:not_bound",
            "nothing fires before the desktop assigns a key, saw " + Seen());
    // The person assigns the key later, in the desktop's settings.
    ChangeShortcuts(&fake, fake.session, "F9", true);
    Expect("bound:F9", "a key assigned after the bind");
    Signal(&fake, "Activated", fake.session, kShortcutId);
    Expect("down", "the late key pressed");
    StopFake(&fake);
  }

  {
    // The portal service restarts or crashes while the key is held: the
    // session died with it, so the hold must end and the binding with it.
    FakePortal fake;
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Expect("bound:Ctrl+`", "bound before the portal goes away");
    Signal(&fake, "Activated", fake.session, kShortcutId);
    Expect("down", "held before the portal goes away");
    GVariant *released = g_dbus_connection_call_sync(
        fake.connection, "org.freedesktop.DBus", "/org/freedesktop/DBus",
        "org.freedesktop.DBus", "ReleaseName",
        g_variant_new("(s)", "org.freedesktop.portal.Desktop"), nullptr,
        G_DBUS_CALL_FLAGS_NONE, -1, nullptr, nullptr);
    Require(released != nullptr, "the fake portal leaves the bus");
    g_variant_unref(released);
    Expect("unavailable:not_bound", "the portal service gone");
    Require(Seen() == "bound:Ctrl+` | down | up | unavailable:not_bound",
            "a vanished portal ends the hold first, saw " + Seen());
    StopFake(&fake);
  }

  {
    // Signals of the wrong shape are ignored, not trusted.
    FakePortal fake;
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Expect("bound:Ctrl+`", "bound before the malformed signals");
    for (const char *member : {"Activated", "Deactivated", "ShortcutsChanged"})
      g_dbus_connection_emit_signal(
          fake.connection, fake.client.c_str(), kPortalPath, kShortcuts,
          member, g_variant_new("(u)", 7u), nullptr);
    Signal(&fake, "Activated", fake.session, kShortcutId);
    Expect("down", "a well-formed press after malformed signals");
    Require(Seen() == "bound:Ctrl+` | down",
            "malformed signals change nothing, saw " + Seen());
    StopFake(&fake);
  }

  {
    // A desktop that refuses the session has declined, not failed.
    FakePortal fake;
    fake.session_code = 2;
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Expect("unavailable:not_bound", "a session the desktop refuses");
    Require(fake.binds == 0, "nothing is bound in a refused session");
    StopFake(&fake);
  }

  {
    // A session answered with something that is not an object path.
    FakePortal fake;
    fake.session_handle = "not a path";
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Expect("failed:The desktop portal did not open a shortcut session.",
           "a malformed session handle");
    Require(fake.binds == 0, "nothing is bound without a session");
    StopFake(&fake);
  }

  {
    // A bind the portal rejects outright says why, and stays failed.
    FakePortal fake;
    fake.bind_error = "Shortcuts are disabled by policy.";
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Require(WaitFor([] { return Seen().starts_with("failed:"); }, 3000),
            "a rejected bind fails, saw " + Seen());
    Require(Seen().find("Shortcuts are disabled by policy.") !=
                std::string::npos,
            "the failure carries the portal's own message, saw " + Seen());
    GVariantBuilder results;
    g_variant_builder_init(&results, G_VARIANT_TYPE("a{sv}"));
    g_variant_builder_add(&results, "{sv}", "shortcuts",
                          Shortcuts("F9", true));
    Respond(&fake, fake.bind_request, 0, g_variant_builder_end(&results));
    Settle(200);
    Require(!Saw("bound:F9"),
            "an answer to a rejected bind is ignored, saw " + Seen());
    StopFake(&fake);
  }

  {
    // A rejection that gives no reason is still a failure, not silence.
    FakePortal fake;
    fake.bind_error = "";
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Expect("failed:The desktop portal refused the request.",
           "a bind rejected without a message");
    StopFake(&fake);
  }

  {
    // A portal that will not register the app's ID still binds for it.
    FakePortal fake;
    fake.refuses_registration = true;
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Expect("bound:Ctrl+`", "a bind without a registered ID");
    Require(fake.registered == "com.animama.desktop",
            "registration was attempted");
    StopFake(&fake);
  }

  {
    // A desktop that would not take the app's ID and then leaves the request
    // unanswered: the ID is the likely reason, and one the person can put
    // right, so it is not reported as a failure.
    FakePortal fake;
    fake.refuses_registration = true;
    fake.answers_session = false;
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Expect("unregistered:The desktop portal did not answer.",
           "a silent portal after a refused ID");
    Require(Seen().find("failed") == std::string::npos,
            "a refused ID is not a failure, saw " + Seen());
    StopFake(&fake);
  }

  {
    // The same when the request is rejected outright.
    FakePortal fake;
    fake.refuses_registration = true;
    fake.bind_error = "Not allowed for this app.";
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Expect("unregistered:Not allowed for this app.",
           "a rejected bind after a refused ID");
    StopFake(&fake);
  }

  {
    // A decline is the person's or the desktop's, whatever the ID.
    FakePortal fake;
    fake.refuses_registration = true;
    fake.bind_code = 1;
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Expect("unavailable:not_bound", "a declined bind after a refused ID");
    StopFake(&fake);
  }

  {
    // A portal too old to register anyone has not refused this app.
    FakePortal fake;
    fake.offers_registry = false;
    fake.answers_session = false;
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Expect("failed:The desktop portal did not answer.",
           "a silent portal that has no Registry");
    StopFake(&fake);
  }

  {
    // Stopping while a call is in flight ends the call, not the wait for it.
    FakePortal fake;
    fake.hangs_session_call = true;
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Require(WaitFor([&fake] { return fake.held != nullptr; }, 3000),
            "the session call arrived");
    const long stop = Milliseconds([] { PortalStopHook(); });
    Require(stop < 250, "a stop cancels a call in flight, took " +
                            std::to_string(stop) + " ms");
    Require(Seen().empty(), "a cancelled call reports nothing, saw " + Seen());
    StopFake(&fake);
  }

  {
    // Starting and stopping keeps nothing: no connection, no descriptor.
    FakePortal fake;
    StartFake(&fake, address);
    const auto cycle = [] {
      Start(Binding("Backquote", true));
      Expect("bound:Ctrl+`", "bound in a start and stop cycle");
      PortalStopHook();
      Settle(20);
      Forget();
    };
    cycle();
    const long before = OpenDescriptors();
    for (int count = 0; count < 15; ++count)
      cycle();
    const long after = OpenDescriptors();
    Require(after == before,
            "fifteen starts and stops leave no descriptor open: " +
                std::to_string(before) + " before, " + std::to_string(after) +
                " after");
    StopFake(&fake);
  }

  {
    // The portal binds keys only, and only keys it has a name for.
    std::string error;
    HookConfig mouse;
    mouse.mouse = true;
    mouse.button = 4;
    Require(!PortalStartHook(mouse, [](bool) {}, nullptr, &error) &&
                error.find("keyboard keys only") != std::string::npos,
            "a mouse binding is refused with its reason");
    error.clear();
    Require(!PortalStartHook(Binding("NotAKey", false), [](bool) {}, nullptr,
                             &error) &&
                !error.empty(),
            "an unknown key is refused");
  }

  {
    // The session bus itself goes away while the key is held.
    FakePortal fake;
    StartFake(&fake, address);
    Start(Binding("Backquote", true));
    Expect("bound:Ctrl+`", "bound before the bus goes away");
    Signal(&fake, "Activated", fake.session, kShortcutId);
    Expect("down", "held before the bus goes away");
    g_test_dbus_down(bus);
    Expect("failed:The connection to the desktop portal was lost.",
           "the session bus gone");
    Require(Seen().starts_with("bound:Ctrl+` | down | up | "),
            "a lost bus ends the hold first, saw " + Seen());
    StopFake(&fake);
  }

  g_object_unref(bus);
  std::cout << "hook_linux_portal_test: " << assertions
            << " assertions passed\n";
  return 0;
}
