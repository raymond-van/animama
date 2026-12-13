import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { PressToTalkStatusNote } from "./PressToTalkStatusNote";

function render(
  state: DesktopPressToTalkStatus["state"],
  reason: DesktopPressToTalkStatus["reason"] = null,
  trigger: string | null = null,
) {
  return renderToStaticMarkup(
    <PressToTalkStatusNote status={{ state, reason, trigger }} />,
  );
}

describe("Press to talk status note", () => {
  it("says nothing while Press to talk simply works or is not in use", () => {
    expect(render("listening")).toBe("");
    expect(render("inactive")).toBe("");
    expect(renderToStaticMarkup(<PressToTalkStatusNote status={null} />)).toBe(
      "",
    );
  });

  it("says why global Press to talk is unavailable", () => {
    expect(render("unavailable", "unsupported_system")).toContain(
      "not available on this system",
    );
    const noPortal = render("unavailable", "wayland_no_portal");
    expect(noPortal).toContain("Wayland");
    expect(noPortal).toContain("Global Shortcuts portal");
    expect(render("unavailable", "wayland_mouse_binding")).toContain(
      "keyboard key only",
    );
    expect(render("unavailable", "wayland_not_bound")).toContain(
      "Record the shortcut again",
    );
    // A fresh AppImage on a Wayland desktop: it has no entry to be known by.
    expect(render("unavailable", "wayland_needs_menu_entry")).toContain(
      "Show in application menu",
    );
  });

  it("says a Wayland desktop has yet to confirm the key", () => {
    expect(render("pending")).toContain("Waiting for your desktop");
  });

  it("shows the key the desktop bound, which may differ from the one recorded", () => {
    const bound = render("listening", null, "Ctrl+`");
    expect(bound).toContain("describes it as: Ctrl+`.");
    // Some desktops answer with a phrase, which must read as a quotation.
    expect(render("listening", null, "Press Ctrl+`")).toContain(
      "describes it as: Press Ctrl+`.",
    );
    expect(bound).toContain("desktop&#x27;s shortcut settings");
    // Some desktops bind the key in their own configuration and name none.
    const unnamed = render("listening", null, "");
    expect(unnamed).toContain("Your desktop holds");
  });
});
