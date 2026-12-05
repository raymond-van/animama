import { renderToStaticMarkup } from "react-dom/server";
import { ProductRuntimeProvider } from "@animama/product-ui";
import { describe, expect, it } from "vitest";

import { MoonDenPage } from "./MoonDenPage";

const SNAPSHOT = {
  revision: 3,
  room_id: "den-main",
  channel_id: "den-public",
  status: "current" as const,
  source_generated_at: "2026-12-04T12:00:03.123456789Z",
  content_sha256: "b".repeat(64),
  messages: [
    {
      sender: "Moony",
      body: 'A den message with <img src=x onerror="alert(1)"> and **plain text**.',
    },
    { sender: "Cubi", body: "A second bounded den message." },
  ],
  report_cards: [
    {
      report: "Offline report <script>alert(1)</script> completed.",
      report_evidence: [
        {
          kind: "url" as const,
          value: "https://example.invalid/must-not-open",
        },
        { kind: "path" as const, value: "/synthetic/not-a-readable-file.txt" },
      ],
    },
  ],
};

describe("MoonDenPage", () => {
  it("renders bounded den text and opaque evidence without HTML, links, or action controls", () => {
    const html = renderToStaticMarkup(
      <ProductRuntimeProvider
        owner={{ id: "owner" }}
        capabilities={{ chat: true }}
        transport={{
          baseUrl: "https://api.example.test",
          fetch: async () => {
            throw new Error("Unexpected request during render");
          },
        }}
      >
        <MoonDenPage state={{ status: "current", snapshot: SNAPSHOT }} />
      </ProductRuntimeProvider>,
    );

    expect(html).toContain("Moon Den");
    expect(html).toContain("den-main");
    expect(html).toContain("den-public");
    expect(html).toContain("Moony");
    expect(html).toContain("Cubi");
    expect(html).toContain("New");
    expect(html).toContain("Snapshot source time");
    expect(html).toContain('dateTime="2026-12-04T12:00:03.123456789Z"');
    expect(html).toContain("&lt;img src=x onerror=");
    expect(html).toContain("**plain text**");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("url:https://example.invalid/must-not-open");
    expect(html).toContain("path:/synthetic/not-a-readable-file.txt");
    expect(html).toContain("opaque references");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<strong>plain text</strong>");
    expect(html).not.toContain('href="https://example.invalid');
    expect(html).not.toContain('href="/synthetic/');
    expect(html).toContain("Ask Moony");
    expect(html).toContain("Ask about this den snapshot only.");
    expect(html).toContain(
      "Projection view · no chat history, tools, or den writes",
    );
    expect(html).toContain("Ask the big sis about this snapshot");
    expect(html).toContain("What happened between us in this snapshot?");
    expect(html).toContain('maxLength="4000"');
    expect(html).toContain('type="submit"');
    expect(html).toContain("disabled");
    expect(html).not.toContain("Acknowledge");
    expect(html).not.toContain("Resolve");
    expect(html).not.toContain("task reported");
    expect(html).not.toContain("full history");
    expect(
      (html.match(/Snapshot source time/g) ?? []).length,
    ).toBeGreaterThanOrEqual(3);
  });

  it.each([
    {
      state: { status: "not-enabled" } as const,
      expected: "Moon Den is not enabled here",
      absent: "Open your owner-authorized browser session",
    },
    {
      state: { status: "owner-required" } as const,
      expected: "Owner access is required",
      absent: "Moon Den is not enabled here",
    },
    {
      state: { status: "unavailable" } as const,
      expected: "Previous messages and reports are hidden",
      absent: "Moon Den is not enabled here",
    },
  ])(
    "renders $state.status as a settled read-only state",
    ({ state, expected, absent }) => {
      const html = renderToStaticMarkup(<MoonDenPage state={state} />);
      expect(html).toContain(expected);
      expect(html).not.toContain(absent);
      expect(html).not.toContain(CURRENT_BODY_FOR_UNEXPECTED_LEAK);
      expect(html).not.toContain("den-main");
      expect(html).not.toContain("den-public");
      expect(html).not.toContain("<time");
      expect(html).not.toContain("Acknowledge");
      expect(html).not.toContain("Resolve");
      expect(html).not.toContain("<textarea");
    },
  );

  it("shows loading only before the first response, not as a hidden error fallback", () => {
    const loading = renderToStaticMarkup(<MoonDenPage isLoading />);
    const settled = renderToStaticMarkup(
      <MoonDenPage state={{ status: "unavailable" }} />,
    );

    expect(loading).toContain("Reading the current den projection");
    expect(settled).not.toContain("Reading the current den projection");
    expect(settled).toContain("Moon Den is unavailable right now");
  });
});

const CURRENT_BODY_FOR_UNEXPECTED_LEAK = "A den message with";
