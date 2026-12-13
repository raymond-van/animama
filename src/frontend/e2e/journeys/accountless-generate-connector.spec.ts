import type { Locator, Page } from "playwright/test";

import { expect, test } from "../fixtures/animama";

/**
 * The connector, from pairing to revoking (spec R9): a person pairs an
 * outside agent client on the Generate page, that client authors a Gesture
 * draft through the connector's tools, the open page checks the draft and
 * draws its review frames, and revoking ends the client's access.
 *
 * The client here is this test's own code: it speaks the connector's
 * protocol with Node's `fetch`, as an agent client built on Node does, and
 * has no model. So nothing in the journey spends anything, and a stack
 * started with `ANIMAMA_LLM_SKIP` serves it. The page's validation, motion
 * checks and review sheets are real.
 *
 * The one credential in the journey is the connection's token, which the
 * page shows once. It is presented to the connector's own path only, which
 * is the one local route admitted by a credential (ADR 0044); the journey
 * also proves that the token opens no page route.
 */
const JOURNEY_KEY = "generate-connector-authoring";
/** Where the connector leaves a draft that loads; `failed` is not expected here. */
const SETTLED = /^(?:ready|warnings)$/;
const SETTLE_TIMEOUT_MS = 90_000;
const TOOL_NAMES = [
  "get_authoring_guide",
  "read_example",
  "create_draft",
  "revise_draft",
  "read_draft",
  "list_drafts",
  "check_draft",
  "get_review_frames",
];

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required for the connector journey.`);
  return value;
}

/** The run's ten-digit timestamp, which makes this run's names unique. */
function runDigits(runId: string): string {
  const match = /(\d{10})$/.exec(runId);
  if (!match?.[1])
    throw new Error(
      `The connector journey requires a timestamped run; got ${runId}.`,
    );
  return match[1];
}

type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };
type ToolResult = { content: ToolContent[]; isError: boolean };

/** A paired client: the connector's address and the token the page showed. */
class ConnectorClient {
  private id = 0;

  constructor(
    private readonly address: string,
    private readonly token: string,
  ) {}

  /** Post one message of the protocol; returns the HTTP status and the JSON answer. */
  async post(
    method: string,
    params?: Record<string, unknown>,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: Record<string, unknown> | null }> {
    this.id += 1;
    const response = await fetch(this.address, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.id,
        method,
        ...(params ? { params } : {}),
      }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
    };
  }

  /** Call one tool and return its result. */
  async tool(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<ToolResult> {
    const { status, body } = await this.post("tools/call", {
      name,
      arguments: args,
    });
    expect(status, `${name} is answered`).toBe(200);
    return body?.result as ToolResult;
  }
}

function text(result: ToolResult): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

function draftCard(page: Page, draftId: string): Locator {
  return page.locator(
    `[data-testid="generate-draft-card"][data-draft-id="${draftId}"]`,
  );
}

/** Open Generate from the Create page, as a person does. */
async function openGenerate(page: Page): Promise<void> {
  await page.getByRole("link", { name: "Create", exact: true }).click();
  await expect(page).toHaveURL(/\/create(?:[/?#]|$)/);
  await page.getByRole("link", { name: "Open Generate", exact: true }).click();
  await expect(page).toHaveURL(/\/generate(?:[/?#]|$)/);
}

test(`${JOURNEY_KEY} @generate @surface-generate @channel-gesture`, async ({
  animamaEvidence,
  page,
}) => {
  test.setTimeout(300_000);
  const digits = runDigits(requiredEnvironment("ANIMAMA_E2E_RUN_ID"));
  const connectionName = `Journey client ${digits}`;
  const draftName = `Connector Wave ${digits}`;
  const dialog = page.getByTestId("generate-connections-dialog");
  const created = page.getByTestId("generate-connection-created");
  let connectionRevoked = false;
  let conversationId: string | null = null;

  await page.goto("/");
  await page.waitForURL((url) => url.pathname !== "/");
  await openGenerate(page);

  try {
    await test.step("pair a client and read what it needs, once", async () => {
      // A fresh installation shows setup; one with a model or a connection shows the workspace.
      const fromSetup = page.getByTestId("generate-setup-connections");
      const fromHeader = page.getByTestId("generate-connections");
      await expect(fromSetup.or(fromHeader).first()).toBeVisible({
        timeout: 30_000,
      });
      await ((await fromSetup.isVisible()) ? fromSetup : fromHeader).click();
      await expect(dialog).toBeVisible();
      await expect(
        page.getByTestId("generate-connections-unavailable"),
        "the stack is opened on its own computer, so it offers a connector",
      ).toHaveCount(0);

      await page.getByTestId("generate-connection-add").click();
      await page.getByTestId("generate-connection-name").fill(connectionName);
      await page.getByTestId("generate-connection-add-submit").click();
      await expect(created).toBeVisible();
    });

    const address =
      (await page.getByTestId("generate-connection-address").textContent()) ??
      "";
    const header =
      (await page.getByTestId("generate-connection-header").textContent()) ??
      "";
    const command =
      (await page.getByTestId("generate-connection-command").textContent()) ??
      "";
    const code =
      (await page.getByTestId("generate-connection-code").textContent()) ?? "";
    const token = /^Authorization: Bearer (\S+)$/.exec(header.trim())?.[1];
    if (!token) throw new Error("The page showed no connection header.");
    const client = new ConnectorClient(address.trim(), token);

    await test.step("the page shows the one address and each client's own form of the token", async () => {
      const port = new URL(requiredEnvironment("ANIMAMA_E2E_API_URL")).port;
      expect(address.trim()).toBe(`http://127.0.0.1:${port}/connector/mcp`);
      expect(command.trim()).toBe(
        `claude mcp add --transport http animama ${address.trim()} --header "Authorization: Bearer ${token}" --scope user`,
      );
      expect(code.trim()).toBe(`${address.trim()}#${token}`);
      // The extension file is served with the built app.
      const extension = await page.request.get(
        "/downloads/animama-authoring.mcpb",
      );
      expect(extension.status()).toBe(200);
      expect((await extension.body()).subarray(0, 2).toString()).toBe("PK");
      await animamaEvidence.attachJson(`${JOURNEY_KEY}-paired`, {
        address: address.trim(),
        tokenLength: token.length,
        extensionBytes: (await extension.body()).length,
      });

      await page.getByTestId("generate-connection-created-done").click();
      await expect(created).toHaveCount(0);
      await expect(dialog.getByTestId("generate-connection")).toContainText(
        connectionName,
      );
      await expect(dialog).not.toContainText(token);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      // With a connection the workspace shows, model or not.
      await expect(page.getByTestId("generate-conversation")).toBeVisible({
        timeout: 30_000,
      });
    });

    await test.step("the token opens the connector and nothing else", async () => {
      const hello = await client.post("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "journey", version: "1" },
      });
      expect(hello.status).toBe(200);
      const listed = await client.post("tools/list");
      const tools = (listed.body?.result as { tools: { name: string }[] })
        .tools;
      expect(tools.map(({ name }) => name)).toEqual(TOOL_NAMES);

      // A page that held the token would still be refused: a browser names itself.
      const asPage = await client.post("tools/list", undefined, {
        origin: new URL(page.url()).origin,
      });
      expect(asPage.status).toBe(403);
      // The token is no key to the page's own routes.
      const pageRoute = await fetch(
        new URL("/v1/generation/connections", address).href,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(pageRoute.status).not.toBe(200);
      const unpaired = await new ConnectorClient(
        address.trim(),
        `amc_${"x".repeat(43)}`,
      ).post("tools/list");
      expect(unpaired.status).toBe(401);
    });

    let draftId = "";
    let version = 0;
    await test.step("the client reads the guide and an example, and writes a draft", async () => {
      const guide = await client.tool("get_authoring_guide", {
        kind: "gesture",
      });
      expect(guide.isError).toBe(false);
      expect(text(guide)).toContain("animaPoseClip/2.0");
      const example = await client.tool("read_example", {
        kind: "gesture",
        name: "wave-hello",
      });
      expect(example.isError).toBe(false);
      const clip = JSON.parse(text(example)) as Record<string, unknown>;

      const refused = await client.tool("create_draft", {
        kind: "gesture",
        clip: { schema: "animaPoseClip/2.0" },
        name: draftName,
      });
      expect(refused.isError, "an invalid clip is refused").toBe(true);

      const made = await client.tool("create_draft", {
        kind: "gesture",
        clip,
        name: draftName,
        ai_description: "Use for a friendly hello. A wave from a journey.",
        selector_id: `connector_wave_${digits}`,
      });
      expect(made.isError, text(made)).toBe(false);
      const stored = JSON.parse(text(made).split("\n")[0] ?? "{}") as {
        draft_id: string;
        conversation_id: string;
        version: number;
      };
      draftId = stored.draft_id;
      conversationId = stored.conversation_id;
      version = stored.version;
    });

    await test.step("the draft appears on the page, which checks it", async () => {
      const card = draftCard(page, draftId);
      // The page opens a client's conversation by itself only when the open
      // one is empty; otherwise the person opens it from the menu.
      if (!(await card.isVisible().catch(() => false))) {
        await page.getByTestId("generate-conversations-menu").click();
        await page
          .getByTestId("generate-conversation-item")
          .filter({ hasText: draftName })
          .first()
          .click();
      }
      await expect(card).toBeVisible({ timeout: 30_000 });
      await expect(card).toContainText(draftName);
      await expect(card.getByTestId("generate-draft-status")).toHaveAttribute(
        "data-status",
        SETTLED,
        { timeout: SETTLE_TIMEOUT_MS },
      );
      // The conversation is the client's to write: the page takes no request there.
      await expect(page.getByTestId("generate-requests-off")).toBeVisible();
      await expect(page.getByTestId("generate-requests-off")).toContainText(
        connectionName,
      );
    });

    await test.step("the client gets the page's checks and frames, and revises", async () => {
      const check = await client.tool("check_draft", { draft_id: draftId });
      expect(check.isError).toBe(false);
      expect(text(check)).toMatch(
        new RegExp(`^Checks of version ${version}\\.`),
      );
      expect(text(check)).not.toMatch(/expression_names/u);

      const frames = await client.tool("get_review_frames", {
        draft_id: draftId,
      });
      expect(frames.isError, text(frames)).toBe(false);
      const images = frames.content.filter((item) => item.type === "image");
      expect(images.length, text(frames)).toBe(2);
      for (const image of images) {
        if (image.type !== "image") continue;
        expect(image.mimeType).toBe("image/jpeg");
        const bytes = Buffer.from(image.data, "base64");
        // A JPEG, and more than an empty canvas would be.
        expect(bytes.subarray(0, 2).toString("hex")).toBe("ffd8");
        expect(bytes.length).toBeGreaterThan(20_000);
        await animamaEvidence.attachBuffer(
          `${JOURNEY_KEY}-review-sheet`,
          bytes,
          "image/jpeg",
        );
      }

      const revised = await client.tool("revise_draft", {
        draft_id: draftId,
        ai_description: "Use for a friendly hello. A wave, revised once.",
      });
      expect(revised.isError, text(revised)).toBe(false);
      const next = (
        JSON.parse(text(revised).split("\n")[0] ?? "{}") as {
          version: number;
        }
      ).version;
      expect(next).toBe(version + 1);
      let rechecked = await client.tool("check_draft", { draft_id: draftId });
      for (
        let attempt = 0;
        attempt < 3 && !text(rechecked).startsWith("Checks of version");
        attempt += 1
      )
        rechecked = await client.tool("check_draft", { draft_id: draftId });
      expect(text(rechecked)).toMatch(
        new RegExp(`^Checks of version ${next}\\.`),
      );
      const read = await client.tool("read_draft", { draft_id: draftId });
      const stored = JSON.parse(text(read)) as {
        version: number;
        details: { ai_description: string };
      };
      expect(stored.version).toBe(next);
      expect(stored.details.ai_description).toContain("revised once");
      // The page offers the version from before the client's revision.
      await expect(draftCard(page, draftId)).toBeVisible();
      await animamaEvidence.attachJson(`${JOURNEY_KEY}-authored`, {
        draftId,
        versions: [version, next],
        frames: images.length,
      });
    });

    await test.step("revoking ends the client's access and keeps its draft", async () => {
      await page.getByTestId("generate-connections").click();
      await expect(dialog).toBeVisible();
      await dialog
        .getByTestId("generate-connection")
        .filter({ hasText: connectionName })
        .getByTestId("generate-connection-revoke")
        .click();
      await page
        .getByRole("button", { name: "Revoke", exact: true })
        .last()
        .click();
      await expect(
        dialog
          .getByTestId("generate-connection")
          .filter({ hasText: connectionName }),
      ).toHaveCount(0);
      connectionRevoked = true;
      const after = await client.post("tools/list");
      expect(after.status).toBe(401);
      await page.keyboard.press("Escape");
      await expect(draftCard(page, draftId)).toBeVisible();
    });
  } finally {
    // Leave the installation as it was found: no connection and no conversation of this run.
    const headers = { "x-animama-csrf": "1" };
    if (!connectionRevoked) {
      const listed = await page.request.get("/v1/generation/connections");
      const connections = (
        (await listed.json()) as {
          connections: { id: string; name: string }[];
        }
      ).connections;
      for (const connection of connections)
        if (connection.name === connectionName)
          await page.request.delete(
            `/v1/generation/connections/${connection.id}`,
            { headers },
          );
    }
    if (conversationId)
      await page.request.delete(
        `/v1/generation/conversations/${conversationId}`,
        { headers },
      );
  }
});
