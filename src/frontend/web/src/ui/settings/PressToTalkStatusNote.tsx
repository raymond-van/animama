import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

function unavailableText(
  t: TFunction<"settings">,
  reason: DesktopPressToTalkStatus["reason"],
): string {
  switch (reason) {
    case "wayland_no_portal":
      return t("shortcuts.pressToTalkStatus.unavailable.wayland_no_portal");
    case "wayland_mouse_binding":
      return t("shortcuts.pressToTalkStatus.unavailable.wayland_mouse_binding");
    case "wayland_not_bound":
      return t("shortcuts.pressToTalkStatus.unavailable.wayland_not_bound");
    case "wayland_needs_menu_entry":
      return t(
        "shortcuts.pressToTalkStatus.unavailable.wayland_needs_menu_entry",
      );
    default:
      return t("shortcuts.pressToTalkStatus.unavailable.unsupported_system");
  }
}

/**
 * What the Press to talk shortcut row says when the global hold cannot work as
 * recorded: unavailable on this system or session, waiting for a Wayland
 * desktop to answer, or bound by that desktop, which chooses the key itself.
 * Nothing is shown while Press to talk simply works.
 */
export function PressToTalkStatusNote({
  status,
}: {
  status: DesktopPressToTalkStatus | null;
}) {
  const { t } = useTranslation("settings");
  if (!status) return null;
  let text: string | null = null;
  if (status.state === "unavailable") {
    text = unavailableText(t, status.reason);
  } else if (status.state === "pending") {
    text = t("shortcuts.pressToTalkStatus.pending");
  } else if (status.state === "listening" && status.trigger !== null) {
    text = status.trigger
      ? t("shortcuts.pressToTalkStatus.boundTo", { trigger: status.trigger })
      : t("shortcuts.pressToTalkStatus.bound");
  }
  if (text === null) return null;
  return (
    <p className="text-muted-foreground text-xs" role="status">
      {text}
    </p>
  );
}
