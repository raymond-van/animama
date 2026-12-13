import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateStatus } from "../../../../shared/desktop-runtime";
import { DesktopUpdatesPanel, releaseNotesUrl } from "./DesktopUpdatesPanel";

const fixture = vi.hoisted(() => ({
  status: { state: "idle" } as UpdateStatus,
  pending: false,
  error: false,
  run: vi.fn(),
}));
vi.mock("@/hooks/useDesktopUpdates", () => ({
  useDesktopUpdates: () => fixture,
}));
beforeEach(() => {
  fixture.status = { state: "idle" };
  fixture.run.mockClear();
});
describe("desktop update consent", () => {
  it("hides unavailable updater controls and quiet startup checks", () => {
    fixture.status = { state: "unavailable" };
    expect(renderToStaticMarkup(<DesktopUpdatesPanel />)).toBe("");
    fixture.status = { state: "checking" };
    expect(renderToStaticMarkup(<DesktopUpdatesPanel notice />)).toBe("");
  });
  it("shows an available download without starting it and a separate restart after download", () => {
    fixture.status = {
      state: "available",
      version: "0.2.0",
      downloadBytes: 1000,
      minimumFreeBytes: 2000,
    };
    let html = renderToStaticMarkup(<DesktopUpdatesPanel notice />);
    expect(html).toContain("Download update");
    expect(html).toContain("Later");
    expect(html).not.toContain("Restart to install");
    expect(fixture.run).not.toHaveBeenCalled();
    fixture.status = { ...fixture.status, state: "downloaded" };
    html = renderToStaticMarkup(<DesktopUpdatesPanel />);
    expect(html).toContain("Restart to install");
    expect(html).not.toContain("Download update");
  });
  it("explains a blocked referenced-content upgrade and keeps check failures out of the startup notice", () => {
    fixture.status = {
      state: "error",
      code: "update_pack_references_blocked",
      retry: "download",
    };
    expect(renderToStaticMarkup(<DesktopUpdatesPanel />)).toContain(
      "referenced Expanded Included content",
    );
    fixture.status = {
      state: "error",
      code: "update_check_failed",
      retry: "check",
    };
    expect(renderToStaticMarkup(<DesktopUpdatesPanel notice />)).toBe("");
  });
  it("links the offered version's release notes in the browser whenever a version is named", () => {
    const notes =
      'href="https://github.com/raymond-van/animama/releases/tag/v0.2.0" target="_blank" rel="noreferrer"';
    const offered = {
      version: "0.2.0",
      downloadBytes: 1000,
      minimumFreeBytes: 2000,
    };
    const statuses: UpdateStatus[] = [
      { state: "available", ...offered },
      { state: "downloading", ...offered, progress: 0.5 },
      { state: "downloaded", ...offered },
      { state: "restarting", version: "0.2.0" },
      {
        state: "error",
        code: "update_download_failed",
        retry: "download",
        version: "0.2.0",
      },
    ];
    for (const status of statuses) {
      fixture.status = status;
      for (const html of [
        renderToStaticMarkup(<DesktopUpdatesPanel />),
        renderToStaticMarkup(<DesktopUpdatesPanel notice />),
      ]) {
        expect(html, status.state).toContain(notes);
        expect(html, status.state).toContain("What’s new in 0.2.0");
        expect(html, status.state).toContain("(opens in your browser)");
      }
    }
  });
  it("states update sizes in MB and GB", () => {
    fixture.status = {
      state: "available",
      version: "0.2.0",
      downloadBytes: 408_214_784,
      minimumFreeBytes: 1_229_664_256,
    };
    expect(renderToStaticMarkup(<DesktopUpdatesPanel />)).toContain(
      "389.3 MB download · 1.1 GB free space required",
    );
  });
  it("offers no release notes link when no version is offered", () => {
    const statuses: UpdateStatus[] = [
      { state: "idle" },
      { state: "up_to_date" },
      { state: "error", code: "update_check_failed", retry: "check" },
    ];
    for (const status of statuses) {
      fixture.status = status;
      expect(
        renderToStaticMarkup(<DesktopUpdatesPanel />),
        status.state,
      ).not.toContain("releases/tag");
    }
  });
  it("keeps a version inside the release tag path", () => {
    expect(releaseNotesUrl("0.2.0-preview.1")).toBe(
      "https://github.com/raymond-van/animama/releases/tag/v0.2.0-preview.1",
    );
    expect(releaseNotesUrl("1.0.0/../x?y")).toBe(
      "https://github.com/raymond-van/animama/releases/tag/v1.0.0%2F..%2Fx%3Fy",
    );
  });
});
