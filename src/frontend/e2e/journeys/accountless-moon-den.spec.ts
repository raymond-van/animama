import type { Page } from "playwright/test";

import { expect, test, type EvidenceAttachment } from "../fixtures/animama";

const PROJECTION_PATH = "/v1/peers/moony/projection";
const TURN_PATH = `${PROJECTION_PATH}/turn:sse`;
const ORIGINAL_MESSAGE = "Synthetic board snapshot, revision seven.";
const ORIGINAL_REPORT = "Synthetic offline work report, revision seven.";

type FixtureSnapshot = {
  revision: number;
  room_id: string;
  channel_id: string;
  status: "current";
  source_generated_at: string;
  content_sha256: string;
  messages: Array<{ sender: string; body: string }>;
  report_cards: Array<{
    report: string;
    report_evidence: Array<{
      kind: "id" | "url" | "path" | "quote";
      value: string;
    }>;
  }>;
};

function snapshot(
  revision: number,
  messageBody: string,
  report = ORIGINAL_REPORT,
): FixtureSnapshot {
  return {
    revision,
    room_id: "den-main",
    channel_id: "den-public",
    status: "current",
    source_generated_at: `2026-12-04T12:00:${String(revision).padStart(2, "0")}.123456789Z`,
    content_sha256: "c".repeat(64),
    messages: [
      { sender: "Moony", body: messageBody },
      {
        sender: "Cubi",
        body: 'Escaped synthetic text: <img src="https://example.invalid/must-not-load"> **not markdown**',
      },
    ],
    report_cards: [
      {
        report,
        report_evidence: [
          { kind: "id", value: "synthetic-event-42" },
          { kind: "url", value: "https://example.invalid/must-not-open" },
          { kind: "path", value: "/synthetic/not-a-readable-file.txt" },
        ],
      },
    ],
  };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
}

function projectionDocument(body?: FixtureSnapshot): string {
  if (!body) {
    return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Moon Den</title></head><body data-available="false"><p>Moon Den projection is unavailable.</p></body></html>';
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Moon Den</title></head><body data-available="true"><pre id="projection">${escapeHtml(
    JSON.stringify(body),
  )}</pre></body></html>`;
}

type ObservedRequest = { method: string; path: string; url: string };

async function installOfflineProjectionGuard(
  page: Page,
  respond: () => { status: number; body: string },
): Promise<ObservedRequest[]> {
  const configuredBaseUrl = test.info().project.use.baseURL;
  if (typeof configuredBaseUrl !== "string") {
    throw new Error(
      "Moon Den fixture requires the configured application origin.",
    );
  }
  const origin = new URL(configuredBaseUrl).origin;
  const requests: ObservedRequest[] = [];
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    if (url.protocol === "data:" || url.protocol === "blob:") {
      await route.continue();
      return;
    }
    if (url.origin !== origin) {
      requests.push({ method, path, url: url.href });
      await route.abort("blockedbyclient");
      return;
    }
    if (path.startsWith("/v1/")) {
      requests.push({ method, path, url: url.href });
      if (method !== "GET") {
        await route.abort("blockedbyclient");
        return;
      }
      if (path === PROJECTION_PATH) {
        const response = respond();
        await route.fulfill({
          status: response.status,
          contentType: "text/html; charset=utf-8",
          headers: { "Cache-Control": "no-store" },
          body: response.body,
        });
        return;
      }
      // Startup needs the same synthetic local installation as the retained
      // browser fixtures. This is never a real owner row or a den response.
      if (path === "/v1/runtime-context") {
        await route.fulfill({
          json: {
            principal_id: "moon-den-offline-owner",
            display_name: "Moon Den Offline Fixture",
            first_run_complete: true,
            bootstrap_status: "ready",
            failed_steps: [],
          },
        });
        return;
      }
    }
    await route.continue();
  });
  return requests;
}

function expectReadOnlyRequests(requests: ObservedRequest[]): void {
  expect(requests.filter((request) => request.method !== "GET")).toEqual([]);
  expect(
    requests.filter((request) => request.url.includes("example.invalid")),
  ).toEqual([]);
  expect(
    requests.filter((request) => request.path.includes("not-a-readable-file")),
  ).toEqual([]);
  expect(
    requests.filter((request) => request.path.startsWith("/v1/memory")),
  ).toEqual([]);
  expect(
    requests.filter((request) => request.path.includes("chat:sse")),
  ).toEqual([]);
  expect(requests.filter((request) => /wake/i.test(request.path))).toEqual([]);
  expect(
    requests.filter(
      (request) =>
        request.path === PROJECTION_PATH && request.url.includes("?"),
    ),
  ).toEqual([]);
}

async function capture(
  page: Page,
  evidence: EvidenceAttachment,
  name: string,
  viewport: { width: number; height: number },
): Promise<string> {
  await page.setViewportSize(viewport);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.evaluate(() => document.fonts.ready);
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    )
    .toBe(true);
  await expect
    .poll(() =>
      page
        .getByRole("heading", { name: "Moon Den", exact: true })
        .evaluate((heading) => {
          const bounds = heading.getBoundingClientRect();
          return bounds.left >= 0 && bounds.right <= window.innerWidth;
        }),
    )
    .toBe(true);
  const path = test.info().outputPath(`${name}.png`);
  await page.screenshot({ path, animations: "disabled" });
  await evidence.attachBuffer(
    name,
    await page.screenshot({ animations: "disabled" }),
    "image/png",
  );
  return path;
}

test("Moon Den direct route and sidebar replace only the synthetic board snapshot @read-only @moon-den", async ({
  page,
  animamaEvidence,
}) => {
  let current = snapshot(7, ORIGINAL_MESSAGE);
  const requests = await installOfflineProjectionGuard(page, () => ({
    status: 200,
    body: projectionDocument(current),
  }));
  const screenshots: string[] = [];

  await page.goto("/moon-den", { waitUntil: "domcontentloaded" });
  await expect(
    page.getByRole("heading", { name: "Moon Den", exact: true }),
  ).toBeVisible();
  await expect(page.getByText(ORIGINAL_MESSAGE, { exact: true })).toBeVisible();
  await expect(page.getByText(ORIGINAL_REPORT, { exact: true })).toBeVisible();
  await expect(page.getByText("den-main", { exact: true })).toBeVisible();
  await expect(page.getByText("den-public", { exact: true })).toBeVisible();
  await expect(page.getByText("New", { exact: true })).toBeVisible();
  await page.getByText("Evidence references", { exact: false }).click();
  await expect(
    page.getByText("id:synthetic-event-42", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("url:https://example.invalid/must-not-open", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByText("path:/synthetic/not-a-readable-file.txt", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("textbox", { name: /ask the big sis/i })).toHaveAttribute(
    "maxlength",
    "4000",
  );
  await expect(
    page.getByRole("button", { name: /acknowledge|resolve/i }),
  ).toHaveCount(0);
  await expect(page.locator("pre#projection")).toHaveCount(0);
  await expect(page.locator('a[href*="example.invalid"]')).toHaveCount(0);
  await expect(page.locator('a[href*="not-a-readable-file"]')).toHaveCount(0);
  await expect(
    page.getByText("**not markdown**", { exact: false }),
  ).toBeVisible();
  await expect(page.locator('img[src*="example.invalid"]')).toHaveCount(0);

  current = snapshot(8, "Replacement after direct browser reload.");
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(
    page.getByText(current.messages[0]!.body, { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(ORIGINAL_MESSAGE, { exact: true })).toHaveCount(
    0,
  );

  await page.goto("/library", { waitUntil: "domcontentloaded" });
  current = snapshot(9, "Replacement after the real sidebar navigation.");
  await page.getByRole("link", { name: "Moon Den", exact: true }).click();
  await expect(page).toHaveURL(/\/moon-den(?:[/?#]|$)/);
  await expect(
    page.getByText(current.messages[0]!.body, { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(ORIGINAL_REPORT, { exact: true })).toBeVisible();

  screenshots.push(
    await capture(page, animamaEvidence, "moon-den-current-1280x900", {
      width: 1280,
      height: 900,
    }),
  );
  screenshots.push(
    await capture(page, animamaEvidence, "moon-den-current-390x844", {
      width: 390,
      height: 844,
    }),
  );
  expectReadOnlyRequests(requests);
  expect(
    requests.filter((request) => request.path === PROJECTION_PATH).length,
  ).toBeGreaterThanOrEqual(3);
  await animamaEvidence.attachJson("moon-den-current-read-only-requests", {
    requests,
    screenshots,
  });
});

test("Moon Den hides old content on an unavailable replacement and exposes no stale time @read-only @moon-den", async ({
  page,
  animamaEvidence,
}) => {
  let response = {
    status: 200,
    body: projectionDocument(snapshot(7, ORIGINAL_MESSAGE)),
  };
  const requests = await installOfflineProjectionGuard(page, () => response);
  await page.goto("/moon-den", { waitUntil: "domcontentloaded" });
  await expect(page.getByText(ORIGINAL_MESSAGE, { exact: true })).toBeVisible();
  await expect(page.getByText(ORIGINAL_REPORT, { exact: true })).toBeVisible();

  response = { status: 200, body: projectionDocument() };
  await expect(
    page.getByText("Previous messages and reports are hidden", {
      exact: false,
    }),
  ).toBeVisible({
    timeout: 12_000,
  });
  await expect(page.getByText(ORIGINAL_MESSAGE, { exact: true })).toHaveCount(
    0,
  );
  await expect(page.getByText(ORIGINAL_REPORT, { exact: true })).toHaveCount(0);
  await expect(page.locator("time")).toHaveCount(0);
  await expect(
    page.getByText("id:synthetic-event-42", { exact: true }),
  ).toHaveCount(0);

  const screenshots = [
    await capture(page, animamaEvidence, "moon-den-unavailable-1280x900", {
      width: 1280,
      height: 900,
    }),
    await capture(page, animamaEvidence, "moon-den-unavailable-390x844", {
      width: 390,
      height: 844,
    }),
  ];
  expectReadOnlyRequests(requests);
  await animamaEvidence.attachJson("moon-den-unavailable-read-only-requests", {
    requests,
    screenshots,
  });
});

test("Moon Den distinguishes 503, feature-off 404, and owner-gate 401 without memory or chat fallbacks @read-only @moon-den", async ({
  page,
  animamaEvidence,
}) => {
  let response = {
    status: 503,
    body: projectionDocument(snapshot(7, ORIGINAL_MESSAGE)),
  };
  const requests = await installOfflineProjectionGuard(page, () => response);
  await page.goto("/moon-den", { waitUntil: "domcontentloaded" });
  await expect(
    page.getByText("Moon Den is unavailable right now", { exact: true }),
  ).toBeVisible();
  const errorScreenshots = [
    await capture(page, animamaEvidence, "moon-den-error-1280x900", {
      width: 1280,
      height: 900,
    }),
    await capture(page, animamaEvidence, "moon-den-error-390x844", {
      width: 390,
      height: 844,
    }),
  ];

  response = { status: 404, body: '{"detail":"not_found"}' };
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(
    page.getByText("Moon Den is not enabled here", { exact: false }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Reading the current den projection" }),
  ).toHaveCount(0);

  response = {
    status: 200,
    body: projectionDocument(snapshot(7, ORIGINAL_MESSAGE)),
  };
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByText(ORIGINAL_MESSAGE, { exact: true })).toBeVisible();
  await expect(page.getByText(ORIGINAL_REPORT, { exact: true })).toBeVisible();

  response = {
    status: 401,
    body: '{"detail":"credential detail must not surface"}',
  };
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(
    page.getByRole("heading", {
      name: "Owner access is required",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByText("credential detail must not surface", { exact: true }),
  ).toHaveCount(0);
  await expect(page.getByText(ORIGINAL_MESSAGE, { exact: true })).toHaveCount(
    0,
  );
  await expect(page.getByText(ORIGINAL_REPORT, { exact: true })).toHaveCount(0);
  await expect(page.locator("time")).toHaveCount(0);
  expectReadOnlyRequests(requests);
  await animamaEvidence.attachJson("moon-den-error-state-read-only-requests", {
    requests,
    screenshots: errorScreenshots,
  });
});

test("Moon Den ask renders a mocked SSE answer as inert plain text @moon-den", async ({
  page,
}) => {
  const current = snapshot(7, ORIGINAL_MESSAGE);
  const answerText =
    'Moony read the den <img src="https://example.invalid/answer-must-not-load"> **not markdown**';
  const turns: Array<{ method: string; body: unknown; csrf: string | null }> =
    [];
  const requests = await installOfflineProjectionGuard(page, () => ({
    status: 200,
    body: projectionDocument(current),
  }));
  // Registered after the guard, so it takes precedence for this one POST only.
  await page.route(
    (url) => url.pathname === TURN_PATH,
    async (route) => {
      const request = route.request();
      turns.push({
        method: request.method(),
        body: request.postDataJSON(),
        csrf: request.headers()["x-animama-csrf"] ?? null,
      });
      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        headers: { "Cache-Control": "no-store" },
        body: `event: projection-view\ndata: ${JSON.stringify({
          type: "projection-view",
          label: "# Moon Den Projection",
          text: answerText,
          source_generated_at: current.source_generated_at,
          content_sha256: current.content_sha256,
          revision: current.revision,
        })}\n\n`,
      });
    },
  );

  await page.goto("/moon-den", { waitUntil: "domcontentloaded" });
  await expect(page.getByText(ORIGINAL_MESSAGE, { exact: true })).toBeVisible();
  await page
    .getByRole("textbox", { name: /ask the big sis/i })
    .fill("What happened in this snapshot?");
  await page.getByRole("button", { name: "Ask Moony", exact: true }).click();

  await expect(page.getByText(answerText, { exact: true })).toBeVisible();
  await expect(page.locator('img[src*="example.invalid"]')).toHaveCount(0);
  expect(turns).toEqual([
    {
      method: "POST",
      body: { text: "What happened in this snapshot?", expectedRevision: 7 },
      csrf: "1",
    },
  ]);
  expect(
    requests.filter((request) => request.url.includes("example.invalid")),
  ).toEqual([]);
});
