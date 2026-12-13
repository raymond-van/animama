// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PyGenerationConnection,
  PyGenerationConnectionList,
} from "@animama/runtime-contracts/api-types";

import { jsonResponse } from "../testing/generationFixtures";
import {
  click,
  renderInRuntime,
  settle,
  type MountedNode,
} from "../testing/generationHarness";
import { enterPseudoLocale, unmarkedText } from "../testing/pseudoLocale";
import { GenerateConnectionsDialog } from "./GenerateConnectionsDialog";

const outside = vi.hoisted(() => ({
  copied: [] as string[],
  copyWorks: true,
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock("@/lib/diagnostics/copy-text", () => ({
  copyText: async (text: string) => {
    outside.copied.push(text);
    return outside.copyWorks;
  },
}));
vi.mock("sonner", () => ({
  toast: { success: outside.toastSuccess, error: outside.toastError },
}));

const ADDRESS = "http://127.0.0.1:8000/connector/mcp";
const TOKEN = "tok_9f2c4b7e1a5d8c3f6b0e";
// The three forms the backend gives the address and token in. The page shows
// them as given and builds none of them.
const HEADER = `Authorization: Bearer ${TOKEN}`;
const COMMAND = `claude mcp add --transport http animama ${ADDRESS} --header "${HEADER}" --scope user`;
const CODE = `${ADDRESS}#${TOKEN}`;

const connection = (
  overrides: Partial<PyGenerationConnection> = {},
): PyGenerationConnection => ({
  id: "connection-1",
  name: "Claude Code",
  created_at: "2026-12-10T09:00:00Z",
  last_used_at: null,
  ...overrides,
});

/** The pairing routes, as far as the dialog touches them. */
const server = {
  list: null as unknown as PyGenerationConnectionList,
  listDown: false,
  created: [] as unknown[],
  refuseCreate: null as string | null,
  revoked: [] as string[],
  refuseRevoke: false,
};

async function fetch(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  const refusal = (code: string, status: number) =>
    jsonResponse({ detail: { code } }, status);
  if (pathname === "/v1/generation/connections") {
    if (request.method === "GET")
      return server.listDown
        ? refusal("unavailable", 503)
        : jsonResponse(server.list);
    const body = (await request.json()) as { name: string };
    server.created.push(body);
    if (server.refuseCreate)
      return refusal(
        server.refuseCreate,
        server.refuseCreate.endsWith("name_invalid") ? 422 : 409,
      );
    const made = connection({
      id: `connection-${server.list.connections.length + 1}`,
      name: body.name,
      created_at: "2026-12-13T10:00:00Z",
    });
    server.list = {
      ...server.list,
      connections: [...server.list.connections, made],
    };
    return jsonResponse(
      {
        connection: made,
        token: TOKEN,
        address: ADDRESS,
        header: HEADER,
        claude_code_command: COMMAND,
        connection_code: CODE,
      },
      201,
    );
  }
  if (request.method === "DELETE") {
    if (server.refuseRevoke) return refusal("unavailable", 503);
    const id = pathname.split("/").at(-1)!;
    server.revoked.push(id);
    server.list = {
      ...server.list,
      connections: server.list.connections.filter((item) => item.id !== id),
    };
    return jsonResponse(null, 204);
  }
  throw new Error(`Unexpected request: ${request.method} ${pathname}`);
}

let mounted: MountedNode | null = null;
const onOpenChange = vi.fn();
/** Show the dialog, or change whether it is open. */
async function dialog(open = true) {
  const node = (
    <GenerateConnectionsDialog open={open} onOpenChange={onOpenChange} />
  );
  if (mounted) mounted.rerender(node);
  else {
    mounted = renderInRuntime(node, { fetch });
    document.body.append(mounted.container);
  }
  await settle();
}

const find = (testId: string) =>
  document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const findAll = (testId: string) => [
  ...document.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`),
];
const buttonNamed = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].findLast(
    (candidate) => candidate.textContent === text,
  );

/** Type a name for the new connection, as a person does. */
function typeName(text: string) {
  const field = find("generate-connection-name") as HTMLInputElement;
  const setValue = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;
  act(() => {
    setValue.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function add(name?: string) {
  if (name !== undefined) typeName(name);
  await click(find("generate-connection-add-submit"));
  await settle();
}

beforeEach(() => {
  server.list = { address: ADDRESS, limit: 5, connections: [] };
  server.listDown = false;
  server.created = [];
  server.refuseCreate = null;
  server.revoked = [];
  server.refuseRevoke = false;
  outside.copied = [];
  outside.copyWorks = true;
  outside.toastSuccess.mockClear();
  outside.toastError.mockClear();
  onOpenChange.mockClear();
});
afterEach(() => {
  mounted?.unmount();
  mounted?.container.remove();
  mounted = null;
});

describe("the Connections dialog", () => {
  it("says where no connection can be added, and offers no way to add one", async () => {
    server.list = { address: null, limit: 5, connections: [] };
    await dialog();
    const body = find("generate-connections-dialog")!;
    expect(body.textContent).toContain("Connections");
    expect(find("generate-connections-unavailable")!.textContent).toBe(
      "A connection needs Animama opened on the same computer as the client. This Animama is opened from another computer, so no connection can be added here.",
    );
    expect(find("generate-connection-add")).toBeNull();
    expect(find("generate-connection-add-submit")).toBeNull();
    expect(body.textContent).toContain("No connections yet.");
  });

  it("lists the connections with when each was made and last used", async () => {
    server.list.connections = [
      connection(),
      connection({
        id: "connection-2",
        name: "Claude app",
        last_used_at: "2026-12-12T18:30:00Z",
      }),
    ];
    await dialog();
    const rows = findAll("generate-connection");
    expect(rows.map((row) => row.dataset.connectionId)).toEqual([
      "connection-1",
      "connection-2",
    ]);
    expect(rows[0]!.textContent).toContain("Claude Code");
    expect(rows[0]!.textContent).toMatch(/Made .*2026/);
    expect(rows[0]!.textContent).toContain("Not used yet");
    expect(rows[1]!.textContent).toContain("Claude app");
    expect(rows[1]!.textContent).toMatch(/Last used .*2026/);
    // Each Revoke says which connection it revokes.
    expect(
      findAll("generate-connection-revoke").map((button) =>
        button.getAttribute("aria-label"),
      ),
    ).toEqual(["Revoke “Claude Code”", "Revoke “Claude app”"]);
  });

  it("says when the connections cannot be read, and reads them again", async () => {
    server.listDown = true;
    await dialog();
    expect(find("generate-connections-dialog")!.textContent).toContain(
      "Your connections could not be loaded.",
    );
    expect(find("generate-connection-add")).toBeNull();
    server.listDown = false;
    await click(buttonNamed("Try again"));
    await settle();
    expect(find("generate-connection-add")).not.toBeNull();
  });

  it("adds a connection and shows its token once, as a command, a connection code and a header", async () => {
    await dialog();
    // The name starts as a suggestion.
    expect((find("generate-connection-name") as HTMLInputElement).value).toBe(
      "Claude Code",
    );
    await add("  My laptop  ");
    expect(server.created).toEqual([{ name: "My laptop" }]);

    const created = find("generate-connection-created")!;
    expect(created.textContent).toContain("“My laptop” is added");
    expect(created.textContent).toContain(
      "The token in the lines below is shown only now.",
    );
    // The list gives way to the values that are shown once.
    expect(find("generate-connection-add")).toBeNull();
    expect(find("generate-connection-command")!.textContent).toBe(COMMAND);
    expect(find("generate-connection-code")!.textContent).toBe(CODE);
    expect(find("generate-connection-address")!.textContent).toBe(ADDRESS);
    expect(find("generate-connection-header")!.textContent).toBe(HEADER);
    // What to keep in mind, a line each.
    for (const line of [
      "Keep Animama's Generate page open while the client works.",
      "A conversation that Claude runs in its cloud cannot see an extension on this computer.",
      "An organization can block installing an extension from a file.",
      "install it on the Extensions page of Claude's Settings",
      "Paste the connection code into the extension's one setting.",
      "allow the tools when Claude asks",
    ])
      expect(created.textContent).toContain(line);

    // Each value has its own copy button.
    for (const testId of [
      "generate-connection-command-copy",
      "generate-connection-code-copy",
      "generate-connection-address-copy",
      "generate-connection-header-copy",
    ])
      await click(find(testId));
    expect(outside.copied).toEqual([COMMAND, CODE, ADDRESS, HEADER]);
    expect(outside.toastSuccess).toHaveBeenCalledTimes(4);
    // A notice never repeats what was copied.
    expect(JSON.stringify(outside.toastSuccess.mock.calls)).not.toContain(
      TOKEN,
    );
  });

  it("says when a value could not be copied", async () => {
    await dialog();
    await add();
    outside.copyWorks = false;
    await click(find("generate-connection-code-copy"));
    expect(outside.toastError).toHaveBeenCalledWith(
      "Could not copy. Select the text and copy it yourself.",
    );
  });

  it("downloads the extension file from the app's own origin", async () => {
    await dialog();
    await add();
    const clicked: { href: string | null; download: string }[] = [];
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) {
        clicked.push({
          href: this.getAttribute("href"),
          download: this.download,
        });
      });
    try {
      await click(find("generate-connection-extension"));
    } finally {
      anchorClick.mockRestore();
    }
    expect(clicked).toEqual([
      {
        href: "/downloads/animama-authoring.mcpb",
        download: "animama-authoring.mcpb",
      },
    ]);
    // The temporary link is gone again.
    expect(document.querySelector("a[download]")).toBeNull();
  });

  it("keeps the token nowhere once the dialog is closed", async () => {
    await dialog();
    await add();
    expect(document.body.textContent).toContain(TOKEN);
    // Not in the query cache, and not in a mutation's result.
    const caches = () =>
      JSON.stringify([
        mounted!.queryClient
          .getQueryCache()
          .getAll()
          .map(({ state }) => state.data),
        mounted!.queryClient
          .getMutationCache()
          .getAll()
          .map(({ state }) => [state.data, state.variables]),
      ]);
    expect(caches()).not.toContain(TOKEN);
    expect(JSON.stringify({ ...localStorage })).not.toContain(TOKEN);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(TOKEN);

    await dialog(false);
    expect(document.body.textContent).not.toContain(TOKEN);
    // Opened again, it lists the connection and shows no token.
    await dialog(true);
    expect(find("generate-connection-created")).toBeNull();
    expect(document.body.textContent).not.toContain(TOKEN);
    expect(
      findAll("generate-connection").map((row) => row.dataset.connectionId),
    ).toEqual(["connection-1"]);
    expect(caches()).not.toContain(TOKEN);
  });

  it("leaves the one-time values for the list on Done, for good", async () => {
    await dialog();
    await add();
    await click(find("generate-connection-created-done"));
    expect(find("generate-connection-created")).toBeNull();
    expect(document.body.textContent).not.toContain(TOKEN);
    expect(findAll("generate-connection")).toHaveLength(1);
    // The dialog itself stays open.
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("words a refused pairing from its code", async () => {
    await dialog();
    server.refuseCreate = "generation_connection_name_invalid";
    await add("A name");
    expect(find("generate-connection-add-failure")!.textContent).toBe(
      "Give the connection a name of one line, with at most 60 characters.",
    );
    expect(find("generate-connection-created")).toBeNull();

    server.refuseCreate = "generation_connection_limit";
    await add();
    expect(find("generate-connection-add-failure")!.textContent).toBe(
      "You have 5 connections, which is the most there can be. Revoke one to add another.",
    );

    server.refuseCreate = "generation_connector_unavailable";
    await add();
    expect(find("generate-connection-add-failure")!.textContent).toContain(
      "A connection needs Animama opened on the same computer as the client.",
    );

    // A code this page does not know reads as the general failure.
    server.refuseCreate = "something_new";
    await add();
    expect(find("generate-connection-add-failure")!.textContent).toBe(
      "The connection could not be added.",
    );
  });

  it("offers no further connection at the limit, and takes no blank name", async () => {
    server.list.connections = Array.from({ length: 5 }, (_, index) =>
      connection({ id: `connection-${index + 1}`, name: `Client ${index}` }),
    );
    await dialog();
    const submit = find("generate-connection-add-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect(find("generate-connection-add")!.textContent).toContain(
      "You have 5 connections, which is the most there can be. Revoke one to add another.",
    );

    // Below the limit a name is still needed.
    server.list.connections = [];
    mounted!.unmount();
    mounted!.container.remove();
    mounted = null;
    await dialog();
    typeName("   ");
    expect(
      (find("generate-connection-add-submit") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(server.created).toEqual([]);
  });

  it("revokes a connection after a confirmation, and says to remove it in the client too", async () => {
    server.list.connections = [
      connection(),
      connection({ id: "connection-2", name: "Claude app" }),
    ];
    await dialog();
    await click(findAll("generate-connection-revoke")[1]);
    // Nothing is revoked before the confirmation.
    expect(document.body.textContent).toContain("Revoke “Claude app”?");
    expect(document.body.textContent).toContain(
      "The client can no longer reach Animama through this connection.",
    );
    expect(server.revoked).toEqual([]);

    await click(buttonNamed("Revoke"));
    await settle();
    expect(server.revoked).toEqual(["connection-2"]);
    expect(
      findAll("generate-connection").map((row) => row.dataset.connectionId),
    ).toEqual(["connection-1"]);
    expect(find("generate-connection-revoked")!.textContent).toBe(
      "“Claude app” is revoked. Also remove its entry or its extension in the client.",
    );
    expect(document.body.textContent).not.toContain("Revoke “Claude app”?");
  });

  it("keeps the confirmation open when a connection cannot be revoked", async () => {
    server.list.connections = [connection()];
    server.refuseRevoke = true;
    await dialog();
    await click(find("generate-connection-revoke"));
    await click(buttonNamed("Revoke"));
    await settle();
    expect(document.body.textContent).toContain(
      "The connection could not be revoked.",
    );
    expect(document.body.textContent).toContain("Revoke “Claude Code”?");
    expect(findAll("generate-connection")).toHaveLength(1);
    expect(find("generate-connection-revoked")).toBeNull();
  });

  it("takes every word it shows from the catalogs", async () => {
    server.list.connections = [
      connection({ last_used_at: "2026-12-12T18:30:00Z" }),
      connection({ id: "connection-2", name: "Claude app" }),
    ];
    await dialog();
    const leave = await enterPseudoLocale();
    try {
      const data = ["Claude Code", "Claude app"];
      // The list, with a revoke confirmation above it.
      await click(findAll("generate-connection-revoke")[0]);
      expect(unmarkedText(document.body, data)).toEqual([]);
      // Confirmed: the list again, with what to do in the client.
      await click(
        [
          ...document.querySelectorAll<HTMLButtonElement>(
            '[data-slot="dialog-footer"] button',
          ),
        ].at(-1),
      );
      await settle();
      expect(server.revoked).toEqual(["connection-1"]);
      expect(find("generate-connection-revoked")).not.toBeNull();
      expect(unmarkedText(document.body, data)).toEqual([]);

      // A refusal, then the one-time values.
      server.refuseCreate = "generation_connection_limit";
      await add();
      expect(unmarkedText(document.body, data)).toEqual([]);
      server.refuseCreate = null;
      await add("Laptop");
      expect(find("generate-connection-created")).not.toBeNull();
      // The command, the code, the address and the header are instructions
      // for another program, the same in every language.
      expect(
        unmarkedText(document.body, [
          ...data,
          "Laptop",
          find("generate-connection-command")!.textContent!,
          find("generate-connection-code")!.textContent!,
          find("generate-connection-header")!.textContent!,
          ADDRESS,
        ]),
      ).toEqual([]);
    } finally {
      await leave();
    }
  });
});
