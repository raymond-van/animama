import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createRequire } from "node:module";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import { build, createServer as createViteServer } from "vite";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { resolveAppVersion } from "../vite-plugins/app-version";
import {
  BRIDGE_ENTRY,
  CARRIED_TOOLS_ENTRY,
  CONNECTOR_EXTENSION_FILE,
  CONNECTOR_EXTENSION_ROUTE,
  buildConnectorExtension,
  connectorExtensionManifest,
  connectorExtensionPlugin,
  connectorExtensionVersion,
  installConnectorExtensionDownload,
  storeZip,
} from "../vite-plugins/connector-extension";
import { localDevelopmentRouteFence } from "../vite-plugins/local-api-proxy";

type Reason = "missing" | "refused" | "unreachable" | "busy" | "too_large";
type Configuration =
  | { state: "missing" | "malformed" }
  | { state: "ready"; port: number; token: string };
type Carried = { instructions: string; tools: { name: string }[] };
/** What the program exports for these tests; it is CommonJS, as the extension runs it. */
type BridgeModule = {
  CODE_VARIABLE: string;
  SAID: Record<Reason, string>;
  parseConnectionCode(value: unknown): { port: number; token: string } | null;
  readConfiguration(value: unknown): Configuration;
  createBridge(options: {
    configuration: Configuration;
    version: string;
    carried: Carried;
    timeLimitMs?: number;
    log?: (text: string) => void;
  }): { answer(line: string): Promise<unknown> };
};

const sources = fileURLToPath(
  new URL("../connector-extension/", import.meta.url),
);
const bridge = createRequire(import.meta.url)(
  path.join(sources, "bridge.cjs"),
) as BridgeModule;
const carried = JSON.parse(
  readFileSync(path.join(sources, "tools.json"), "utf8"),
) as Carried;

/** A token of the form Animama makes; this one opens nothing. */
const TOKEN = "amc_Zm9yLXRlc3RzLW9ubHktbm90LWEtcmVhbC10b2tlbi0wMTIz";
const VERSION = "1.2.3";
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const codeFor = (port: number) =>
  `http://127.0.0.1:${port}/connector/mcp#${TOKEN}`;

/**
 * The files of a zip, read from its directory the way any reader does, each
 * checked against its own checksum. Only what `storeZip` writes is read:
 * stored files.
 */
function unzip(zip: Buffer): { name: string; bytes: Buffer; date: number }[] {
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  const count = zip.readUInt16LE(end + 10);
  let entry = zip.readUInt32LE(end + 16);
  const files = [];
  for (let index = 0; index < count; index += 1) {
    expect(zip.readUInt32LE(entry)).toBe(0x02014b50);
    const method = zip.readUInt16LE(entry + 10);
    const checksum = zip.readUInt32LE(entry + 16);
    const size = zip.readUInt32LE(entry + 24);
    const nameLength = zip.readUInt16LE(entry + 28);
    const local = zip.readUInt32LE(entry + 42);
    const name = zip.toString("ascii", entry + 46, entry + 46 + nameLength);
    expect(zip.readUInt32LE(local)).toBe(0x04034b50);
    const start =
      local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const bytes = zip.subarray(start, start + size);
    expect(method).toBe(0);
    expect(crc32(bytes)).toBe(checksum);
    files.push({ name, bytes, date: zip.readUInt16LE(entry + 14) });
    entry += 46 + nameLength;
  }
  return files;
}

const built = buildConnectorExtension(VERSION);
const roots: string[] = [];
const servers: Server[] = [];
const clients: Client[] = [];
/** The extension as the Claude app unpacks it: the program is run from here. */
let installed: string;

beforeAll(() => {
  installed = mkdtempSync(path.join(tmpdir(), "animama-extension-"));
  for (const { name, bytes } of unzip(built.mcpb)) {
    mkdirSync(path.dirname(path.join(installed, name)), { recursive: true });
    writeFileSync(path.join(installed, name), bytes);
  }
});

afterAll(() => rmSync(installed, { recursive: true, force: true }));

afterEach(async () => {
  for (const client of clients.splice(0)) {
    const { stdout, stderr } = await client.close();
    // Whatever a test did, the token and the code went to the connector only.
    expect(stdout + stderr).not.toContain(TOKEN);
    expect(stdout + stderr).not.toContain("connector/mcp#");
  }
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

type Seen = {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
};

const reply = (response: ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

/**
 * A stand-in for the connector: it answers every request with its method's
 * name, and takes a notification or a client's own response with a 202.
 */
const echo = (seen: Seen, response: ServerResponse) => {
  const message = JSON.parse(seen.body) as { id?: unknown; method?: string };
  if (message.id === undefined || message.method === undefined) {
    response.writeHead(202);
    response.end();
  } else
    reply(response, 200, {
      jsonrpc: "2.0",
      id: message.id,
      result: { echoed: message.method },
    });
};

/** Listen on a loopback port in place of Animama, and record what arrives. */
async function standIn(
  respond: (seen: Seen, response: ServerResponse) => void = echo,
) {
  const seen: Seen[] = [];
  const server = createServer(
    (request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const arrived = {
          method: request.method ?? "",
          url: request.url ?? "",
          headers: request.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        };
        seen.push(arrived);
        respond(arrived, response);
      });
    },
  );
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { seen, port, code: codeFor(port) };
}

/** A loopback port nothing listens on: Animama closed. */
async function closedPort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

type Answer = {
  jsonrpc: string;
  id: unknown;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
};

/** The Claude app's side: the installed program as a child process, spoken to line by line. */
class Client {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines: string[] = [];
  private readonly waiting: ((line: string) => void)[] = [];
  private readonly exited: Promise<number | null>;
  private stdout = "";
  private stderr = "";

  constructor(code?: string) {
    const env = { ...process.env };
    delete env[bridge.CODE_VARIABLE];
    if (code !== undefined) env[bridge.CODE_VARIABLE] = code;
    this.child = spawn(process.execPath, [path.join(installed, BRIDGE_ENTRY)], {
      env,
    });
    let partial = "";
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.stdout += chunk;
      partial += chunk;
      let end = partial.indexOf("\n");
      while (end >= 0) {
        const line = partial.slice(0, end);
        partial = partial.slice(end + 1);
        const waiter = this.waiting.shift();
        if (waiter) waiter(line);
        else this.lines.push(line);
        end = partial.indexOf("\n");
      }
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderr += chunk;
    });
    this.exited = new Promise((resolve) => this.child.once("close", resolve));
    clients.push(this);
  }

  /** Write text as it is. */
  write(text: string): void {
    this.child.stdin.write(text);
  }

  sendLine(line: string): void {
    this.write(`${line}\n`);
  }

  send(message: unknown): void {
    this.sendLine(JSON.stringify(message));
  }

  /** The next line the program writes, parsed: every line must be one whole message. */
  next(): Promise<Answer> {
    const line = this.lines.shift();
    if (line !== undefined) return Promise.resolve(JSON.parse(line) as Answer);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`No answer; the program said: ${this.stderr}`)),
        10_000,
      );
      this.waiting.push((arrived) => {
        clearTimeout(timer);
        resolve(JSON.parse(arrived) as Answer);
      });
    });
  }

  ask(message: unknown): Promise<Answer> {
    this.send(message);
    return this.next();
  }

  /** Close the program's input and wait for it to exit. */
  async close() {
    if (!this.child.stdin.writableEnded) this.child.stdin.end();
    const status = await this.exited;
    return { status, stdout: this.stdout, stderr: this.stderr };
  }
}

const call = (id: number, name = "check_draft") => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: { draft_id: "d1" } },
});
const toldBy = (reason: Reason) => ({
  content: [{ type: "text", text: bridge.SAID[reason] }],
  isError: true,
});

describe("a connection code", () => {
  it("is the connector's loopback address and a token, and nothing else", () => {
    expect(bridge.parseConnectionCode(codeFor(53123))).toEqual({
      port: 53123,
      token: TOKEN,
    });
    expect(
      bridge.parseConnectionCode(`http://127.0.0.1/connector/mcp#${TOKEN}`),
    ).toEqual({ port: 80, token: TOKEN });
    // Pasted with the space or line break a selection picked up.
    expect(bridge.parseConnectionCode(`  ${codeFor(8000)}\n`)).toEqual({
      port: 8000,
      token: TOKEN,
    });
  });

  it.each([
    [
      "another name for this computer",
      `http://localhost:8000/connector/mcp#${TOKEN}`,
    ],
    [
      "a name that starts like loopback",
      `http://127.0.0.1.evil.test:8000/connector/mcp#${TOKEN}`,
    ],
    [
      "another loopback address",
      `http://127.0.0.2:8000/connector/mcp#${TOKEN}`,
    ],
    ["a short form of loopback", `http://127.1:8000/connector/mcp#${TOKEN}`],
    ["the IPv6 loopback", `http://[::1]:8000/connector/mcp#${TOKEN}`],
    ["https", `https://127.0.0.1:8000/connector/mcp#${TOKEN}`],
    ["a scheme in capitals", `HTTP://127.0.0.1:8000/connector/mcp#${TOKEN}`],
    ["no scheme", `127.0.0.1:8000/connector/mcp#${TOKEN}`],
    ["another path", `http://127.0.0.1:8000/v1/animas#${TOKEN}`],
    ["a longer path", `http://127.0.0.1:8000/connector/mcp/x#${TOKEN}`],
    ["a trailing slash", `http://127.0.0.1:8000/connector/mcp/#${TOKEN}`],
    ["a query", `http://127.0.0.1:8000/connector/mcp?to=evil.test#${TOKEN}`],
    ["a user name", `http://user@127.0.0.1:8000/connector/mcp#${TOKEN}`],
    [
      "a user name and password",
      `http://user:pass@127.0.0.1:8000/connector/mcp#${TOKEN}`,
    ],
    [
      "loopback as the user name of another host",
      `http://127.0.0.1:8000@evil.test/connector/mcp#${TOKEN}`,
    ],
    ["port 0", `http://127.0.0.1:0/connector/mcp#${TOKEN}`],
    ["a port past the last", `http://127.0.0.1:65536/connector/mcp#${TOKEN}`],
    [
      "a port with a leading zero",
      `http://127.0.0.1:08000/connector/mcp#${TOKEN}`,
    ],
    ["an empty port", `http://127.0.0.1:/connector/mcp#${TOKEN}`],
    ["no token", "http://127.0.0.1:8000/connector/mcp"],
    ["an empty token", "http://127.0.0.1:8000/connector/mcp#"],
    ["a short token", "http://127.0.0.1:8000/connector/mcp#amc_short"],
    [
      "a token over the length",
      `http://127.0.0.1:8000/connector/mcp#${"a".repeat(201)}`,
    ],
    [
      "a token with other characters",
      `http://127.0.0.1:8000/connector/mcp#${TOKEN}.x`,
    ],
    ["a token with a space", `http://127.0.0.1:8000/connector/mcp#${TOKEN} x`],
    ["a second line", `${codeFor(8000)}\nHost: evil.test`],
    ["the token alone", TOKEN],
    ["nothing", ""],
  ])("refuses %s", (_what, code) => {
    expect(bridge.parseConnectionCode(code)).toBeNull();
  });

  it("refuses what is not text", () => {
    for (const value of [undefined, null, 8000, { port: 8000 }, [codeFor(1)]])
      expect(bridge.parseConnectionCode(value)).toBeNull();
  });

  it("is told apart from a setting left empty", () => {
    expect(bridge.readConfiguration(codeFor(8000))).toEqual({
      state: "ready",
      port: 8000,
      token: TOKEN,
    });
    for (const empty of [
      undefined,
      "",
      "  \n",
      "${user_config.connection_code}",
    ])
      expect(bridge.readConfiguration(empty)).toEqual({ state: "missing" });
    expect(
      bridge.readConfiguration(`http://localhost:8000/connector/mcp#${TOKEN}`),
    ).toEqual({ state: "malformed" });
  });
});

// Each test starts the program anew; a loaded machine is given time for that.
describe(
  "the extension's program, run as the Claude app runs it",
  {
    timeout: 20_000,
  },
  () => {
    it("posts a message unchanged with the connection's token and relays the answer", async () => {
      const connector = await standIn();
      const client = new Client(connector.code);
      // Spacing and number forms a parser would not keep.
      const line =
        '{"jsonrpc":"2.0",  "id":7,"method":"tools/list","params":{"n":1.0}}';

      client.sendLine(line);

      expect(await client.next()).toEqual({
        jsonrpc: "2.0",
        id: 7,
        result: { echoed: "tools/list" },
      });
      expect(connector.seen).toHaveLength(1);
      const [arrived] = connector.seen;
      expect(arrived).toMatchObject({
        method: "POST",
        url: "/connector/mcp",
        body: line,
      });
      expect(arrived!.headers).toMatchObject({
        host: `127.0.0.1:${connector.port}`,
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        accept: "application/json",
      });
      // The connector refuses what a page would send, and reads no cookie.
      const names = Object.keys(arrived!.headers);
      expect(names).not.toContain("origin");
      expect(names).not.toContain("referer");
      expect(names).not.toContain("cookie");
      expect(names.filter((name) => name.startsWith("sec-fetch-"))).toEqual([]);
      // The handshake form names nothing in headers.
      expect(names.filter((name) => name.startsWith("mcp-"))).toEqual([]);
    });

    it("names the stateless form's version, method and tool in headers", async () => {
      const connector = await standIn();
      const client = new Client(connector.code);
      const meta = { [VERSION_KEY]: "2026-07-28" };

      await client.ask({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "read_draft", arguments: {}, _meta: meta },
      });
      await client.ask({
        jsonrpc: "2.0",
        id: 2,
        method: "server/discover",
        params: { _meta: meta },
      });
      // A value that could not be a header is left out, and the message still goes.
      await client.ask({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "read draft\r\nX-Injected: 1", _meta: meta },
      });

      expect(connector.seen.map(({ headers }) => headers)).toMatchObject([
        {
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": "read_draft",
        },
        {
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "server/discover",
        },
        { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call" },
      ]);
      expect(connector.seen[1]!.headers).not.toHaveProperty("mcp-name");
      expect(connector.seen[2]!.headers).not.toHaveProperty("mcp-name");
      expect(connector.seen[2]!.headers).not.toHaveProperty("x-injected");
    });

    it("writes nothing for a notification, a 202 or text that is no message", async () => {
      const connector = await standIn();
      const client = new Client(connector.code);

      client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      // A response the client posts: the connector takes it with a 202.
      client.send({ jsonrpc: "2.0", id: 9, result: {} });
      client.sendLine("");
      client.sendLine('{"not": "json", private-words');
      client.sendLine('[{"jsonrpc":"2.0","id":1,"method":"ping"}]');
      const answer = await client.ask({
        jsonrpc: "2.0",
        id: 2,
        method: "ping",
      });

      expect(answer).toEqual({
        jsonrpc: "2.0",
        id: 2,
        result: { echoed: "ping" },
      });
      const { status, stdout, stderr } = await client.close();
      expect(status).toBe(0);
      expect(stdout.trimEnd().split("\n")).toHaveLength(1);
      // The notification and the response went to the connector; the rest went nowhere.
      expect(connector.seen.map(({ body }) => JSON.parse(body).id)).toEqual(
        expect.arrayContaining([undefined, 9, 2]),
      );
      expect(connector.seen).toHaveLength(3);
      expect(stderr).toContain("a line that is not a message was ignored");
      expect(stderr).not.toContain("private-words");
    });

    it("relays a refusal that is a protocol answer, whatever its status", async () => {
      const connector = await standIn((seen, response) => {
        const { id, method } = JSON.parse(seen.body) as {
          id: number;
          method: string;
        };
        if (method === "resources/list")
          reply(response, 404, {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: "Method not found" },
          });
        // An error the connector could give no id.
        else
          reply(response, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Invalid request" },
          });
      });
      const client = new Client(connector.code);

      expect(
        await client.ask({ jsonrpc: "2.0", id: 1, method: "resources/list" }),
      ).toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32601, message: "Method not found" },
      });
      // Given the message's id, so the client is not left waiting for it.
      expect(
        await client.ask({ jsonrpc: "1.0", id: 2, method: "ping" }),
      ).toEqual({
        jsonrpc: "2.0",
        id: 2,
        error: { code: -32600, message: "Invalid request" },
      });
    });

    it("answers by itself from its carried copy when Animama is closed", async () => {
      const client = new Client(codeFor(await closedPort()));

      expect(
        await client.ask({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {} },
        }),
      ).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: "animama",
            title: "Animama authoring",
            version: VERSION,
          },
          instructions: carried.instructions,
        },
      });
      // A revision the connector does not answer gets its newest.
      expect(
        (
          await client.ask({
            jsonrpc: "2.0",
            id: "two",
            method: "initialize",
            params: { protocolVersion: "2024-11-05" },
          })
        ).result,
      ).toMatchObject({ protocolVersion: "2025-11-25" });
      client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      expect(
        await client.ask({ jsonrpc: "2.0", id: 3, method: "ping" }),
      ).toEqual({ jsonrpc: "2.0", id: 3, result: {} });
      expect(
        await client.ask({ jsonrpc: "2.0", id: 4, method: "tools/list" }),
      ).toEqual({ jsonrpc: "2.0", id: 4, result: { tools: carried.tools } });
      expect(await client.ask(call(5))).toEqual({
        jsonrpc: "2.0",
        id: 5,
        result: toldBy("unreachable"),
      });
      expect(
        await client.ask({ jsonrpc: "2.0", id: 6, method: "resources/list" }),
      ).toEqual({
        jsonrpc: "2.0",
        id: 6,
        error: { code: -32601, message: "Method not found" },
      });

      const { status, stdout, stderr } = await client.close();
      expect(status).toBe(0);
      // Six requests, six answers: the notification got none.
      expect(stdout.trimEnd().split("\n")).toHaveLength(6);
      expect(stderr).toContain(`started, version ${VERSION}`);
      expect(stderr).toContain("Animama is not answering");
    });

    it("answers the stateless form by itself as the connector words it", async () => {
      const client = new Client(codeFor(await closedPort()));
      const meta = { [VERSION_KEY]: "2026-07-28" };
      const supported = [
        "2026-07-28",
        "2025-11-25",
        "2025-06-18",
        "2025-03-26",
      ];

      expect(
        await client.ask({
          jsonrpc: "2.0",
          id: 1,
          method: "server/discover",
          params: { _meta: meta },
        }),
      ).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
          resultType: "complete",
          supportedVersions: supported,
          capabilities: { tools: {} },
          _meta: {
            "io.modelcontextprotocol/serverInfo": {
              name: "animama",
              title: "Animama authoring",
              version: VERSION,
            },
          },
          instructions: carried.instructions,
          ttlMs: 300_000,
          cacheScope: "private",
        },
      });
      expect(
        await client.ask({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: { _meta: meta },
        }),
      ).toEqual({
        jsonrpc: "2.0",
        id: 2,
        result: {
          resultType: "complete",
          tools: carried.tools,
          ttlMs: 300_000,
          cacheScope: "private",
        },
      });
      expect(
        await client.ask({
          ...call(3),
          params: { name: "check_draft", arguments: {}, _meta: meta },
        }),
      ).toEqual({
        jsonrpc: "2.0",
        id: 3,
        result: { resultType: "complete", ...toldBy("unreachable") },
      });
      // A revision the connector does not speak is refused with those it does.
      expect(
        await client.ask({
          jsonrpc: "2.0",
          id: 4,
          method: "server/discover",
          params: { _meta: { [VERSION_KEY]: "2027-01-01" } },
        }),
      ).toEqual({
        jsonrpc: "2.0",
        id: 4,
        error: {
          code: -32022,
          message: "Unsupported protocol version",
          data: { supported, requested: "2027-01-01" },
        },
      });
      expect(
        (await client.ask({ jsonrpc: "2.0", id: 5, method: "server/discover" }))
          .error,
      ).toMatchObject({ code: -32022, data: { requested: "None" } });
    });

    it("tells a tool call that the connection was revoked, and still lists its tools", async () => {
      const connector = await standIn((_seen, response) =>
        reply(response, 401, { error: "connector_unauthorized" }),
      );
      const client = new Client(connector.code);

      expect(await client.ask(call(1))).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: toldBy("refused"),
      });
      expect(bridge.SAID.refused).toMatch(/revoked/u);
      expect(
        (await client.ask({ jsonrpc: "2.0", id: 2, method: "initialize" }))
          .result,
      ).toMatchObject({ serverInfo: { name: "animama" } });
      expect(
        await client.ask({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      ).toEqual({ jsonrpc: "2.0", id: 3, result: { tools: carried.tools } });
      expect(connector.seen).toHaveLength(3);
    });

    it.each<[string, Reason, number, string]>([
      ["a rate limit", "busy", 429, '{"error":"connector_rate_limited"}'],
      [
        "Animama starting or stopping",
        "busy",
        503,
        '{"error":"runtime_starting"}',
      ],
      [
        "a request over the size",
        "too_large",
        413,
        '{"error":"request_body_too_large"}',
      ],
      [
        "an installation without the connector",
        "unreachable",
        404,
        '{"error":"not_found"}',
      ],
      ["another program on the port", "unreachable", 200, "<html>hello</html>"],
      ["JSON that is no protocol answer", "unreachable", 200, '{"ok":true}'],
      [
        "an answer to another message",
        "unreachable",
        200,
        '{"jsonrpc":"2.0","id":99,"result":{}}',
      ],
    ])("says of %s which it is", async (_what, reason, status, body) => {
      const connector = await standIn((_seen, response) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(body);
      });
      const client = new Client(connector.code);

      expect(await client.ask(call(1))).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: toldBy(reason),
      });
    });

    it("reaches nothing without a connection code, or with one that is not a code", async () => {
      const connector = await standIn();
      const unset = new Client();
      // The stand-in's own port under a name the code may not use.
      const wrong = new Client(
        `http://localhost:${connector.port}/connector/mcp#${TOKEN}`,
      );

      expect(await unset.ask(call(1))).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: toldBy("missing"),
      });
      expect(await wrong.ask(call(1))).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: toldBy("refused"),
      });
      for (const client of [unset, wrong])
        expect(
          await client.ask({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        ).toEqual({ jsonrpc: "2.0", id: 2, result: { tools: carried.tools } });
      expect(connector.seen).toEqual([]);
      expect((await unset.close()).stderr).toContain("connection code missing");
      expect((await wrong.close()).stderr).toContain(
        "connection code malformed",
      );
    });

    it("answers several messages at once, each as one whole line", async () => {
      const large = "x".repeat(2 * 1024 * 1024);
      const connector = await standIn((seen, response) => {
        const { id } = JSON.parse(seen.body) as { id: number };
        const send = () =>
          reply(response, 200, {
            jsonrpc: "2.0",
            id,
            result: { text: id === 1 ? large : "small" },
          });
        // The first is still with the connector when the others are answered.
        if (id === 1) setTimeout(send, 300);
        else send();
      });
      const client = new Client(connector.code);

      for (const id of [1, 2, 3])
        client.send({ jsonrpc: "2.0", id, method: "x" });
      const answers = [
        await client.next(),
        await client.next(),
        await client.next(),
      ];

      expect(answers.map(({ id }) => id).sort()).toEqual([1, 2, 3]);
      expect(answers[2]).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: { text: large },
      });
    });

    it("answers what was asked before its input closed, then exits", async () => {
      const connector = await standIn((seen, response) =>
        setTimeout(() => echo(seen, response), 100),
      );
      const client = new Client(connector.code);

      // A last message without a line ending is still one.
      client.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
      const { status, stdout } = await client.close();

      expect(status).toBe(0);
      expect(JSON.parse(stdout)).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: { echoed: "ping" },
      });
    });
  },
);

describe("the bridge's limits", () => {
  const options = (port: number, log: string[] = []) => ({
    configuration: { state: "ready" as const, port, token: TOKEN },
    version: VERSION,
    carried,
    log: (text: string) => log.push(text),
  });

  it("stops waiting for the connector at its time limit", async () => {
    // A connector that takes the request and never answers.
    const connector = await standIn(() => undefined);
    const log: string[] = [];
    const { answer } = bridge.createBridge({
      ...options(connector.port, log),
      timeLimitMs: 50,
    });

    expect(await answer(JSON.stringify(call(1)))).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: toldBy("busy"),
    });
    expect(log).toEqual(["Animama is busy or did not answer in time"]);
  });

  it("does not send a request larger than the connector accepts", async () => {
    const connector = await standIn();
    const { answer } = bridge.createBridge(options(connector.port));
    const line = JSON.stringify({
      ...call(1, "create_draft"),
      params: {
        name: "create_draft",
        arguments: { clip: "x".repeat(4 * 1024 * 1024) },
      },
    });

    expect(await answer(line)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: toldBy("too_large"),
    });
    expect(connector.seen).toEqual([]);
  });

  it("logs the connector's state only when it changes, in fixed words", async () => {
    const connector = await standIn();
    const log: string[] = [];
    const { answer } = bridge.createBridge(options(connector.port, log));

    await answer(JSON.stringify(call(1)));
    await answer(JSON.stringify(call(2)));
    await answer("not a message");

    expect(log).toEqual([
      "Animama is answering",
      "a line that is not a message was ignored",
    ]);
  });
});

describe("the extension's manifest", () => {
  const manifest = connectorExtensionManifest(VERSION) as {
    tools: { name: string; description: string }[];
  } & Record<string, unknown>;

  it("has what the MCPB manifest specification requires", () => {
    expect(manifest).toMatchObject({
      manifest_version: "0.3",
      name: "animama-authoring",
      display_name: "Animama authoring",
      version: VERSION,
      author: { name: "Animama" },
      compatibility: { platforms: ["darwin", "win32", "linux"] },
    });
    expect(typeof manifest.description).toBe("string");
    // Not named after the client it is installed in, or after its maker.
    expect(`${manifest.name} ${manifest.display_name}`).not.toMatch(
      /claude|anthropic/iu,
    );
  });

  it("runs one program on the app's own Node, with the connection code as its one setting", () => {
    expect(manifest.server).toEqual({
      type: "node",
      entry_point: BRIDGE_ENTRY,
      mcp_config: {
        command: "node",
        args: [`\${__dirname}/${BRIDGE_ENTRY}`],
        env: { [bridge.CODE_VARIABLE]: "${user_config.connection_code}" },
      },
    });
    expect(manifest.user_config).toEqual({
      connection_code: {
        type: "string",
        title: "Connection code",
        description: expect.any(String),
        // Kept by the app in the operating system's secure storage.
        sensitive: true,
        required: true,
      },
    });
  });

  it("names the eight tools the program carries", () => {
    expect(manifest.tools).toHaveLength(8);
    expect(manifest.tools.map(({ name }) => name)).toEqual(
      carried.tools.map(({ name }) => name),
    );
    for (const tool of manifest.tools)
      expect(tool.description).toMatch(/^[A-Z].+\.$/u);
  });

  it("takes the app's version when it is one a manifest may carry", () => {
    const release = resolveAppVersion({});
    expect(connectorExtensionVersion("9.9.9-custom")).toBe("9.9.9-custom");
    // Development Compose labels its build `local`.
    expect(connectorExtensionVersion("local")).toBe(release);
    expect(connectorExtensionVersion("1.2")).toBe(release);
    expect(() => connectorExtensionManifest("local")).toThrow(
      /Not a semantic version/u,
    );
  });
});

describe("the extension file", () => {
  it("holds the manifest, the program and its tool list, and nothing else", () => {
    const files = unzip(built.mcpb);
    expect(files.map(({ name }) => name)).toEqual([
      "manifest.json",
      BRIDGE_ENTRY,
      CARRIED_TOOLS_ENTRY,
    ]);
    expect(files[0]!.bytes.equals(built.manifest)).toBe(true);
    expect(files[1]!.bytes.equals(built.bridge)).toBe(true);
    expect(files[2]!.bytes.equals(built.tools)).toBe(true);
    expect(JSON.parse(built.manifest.toString("utf8"))).toEqual(
      connectorExtensionManifest(VERSION),
    );
    expect(
      built.bridge.equals(readFileSync(path.join(sources, "bridge.cjs"))),
    ).toBe(true);
  });

  it("is the same bytes from the same sources, whenever it is built", () => {
    expect(buildConnectorExtension(VERSION).mcpb.equals(built.mcpb)).toBe(true);
    // No file in it carries the time of the build.
    for (const { date } of unzip(built.mcpb)) expect(date).toBe(0x21);
    // Entries are sorted by name, whatever order they were given in.
    const a: [string, Buffer] = ["a.txt", Buffer.from("hello\n")];
    const b: [string, Buffer] = ["dir/b.txt", Buffer.alloc(0)];
    const small = storeZip([b, a]);
    expect(small.equals(storeZip([a, b]))).toBe(true);
    expect(unzip(small).map(({ name }) => name)).toEqual([
      "a.txt",
      "dir/b.txt",
    ]);
    // The format's bytes themselves, as `unzip -t` and Python's `zipfile`
    // accepted them when this was written.
    expect(createHash("sha256").update(small).digest("hex")).toBe(
      "7b3852a53878cbd44f8d9efdf8e7442bde844c23445440ab5c201bcaf5acfcbb",
    );
  });

  it("carries nothing of the computer it was built on", () => {
    // The desktop stage refuses a web file that names the build user's home.
    for (const place of [homedir(), process.cwd()])
      expect(built.mcpb.includes(place)).toBe(false);
  });

  it("refuses a name that would not be the same on every system", () => {
    for (const name of ["/absolute.txt", "café.txt", "line\nbreak"])
      expect(() => storeZip([[name, Buffer.alloc(0)]])).toThrow(
        /Not a plain relative name/u,
      );
  });

  it("carries a program that needs nothing but Node's own modules", () => {
    const program = built.bridge.toString("utf8");
    const required = [...program.matchAll(/require\("([^"]+)"\)/gu)].map(
      ([, name]) => name!,
    );
    expect(required.length).toBeGreaterThan(0);
    for (const name of required) expect(name).toMatch(/^node:/u);
    expect(program).not.toMatch(/\bimport\(|\bfetch\(/u);
    // No address is written in it but this computer's loopback.
    const hosts = [...program.matchAll(/https?:\/\/([^/\s`"']+)/gu)];
    for (const [, host] of hosts) expect(host).toMatch(/^127\.0\.0\.1/u);
  });
});

describe("serving the extension", () => {
  /** The development server's middleware, on a real socket. */
  async function devServer() {
    let handler: (
      request: IncomingMessage,
      response: ServerResponse,
      next: () => void,
    ) => void;
    installConnectorExtensionDownload(
      {
        middlewares: {
          use(value) {
            handler = value;
          },
        },
      },
      VERSION,
    );
    const server = createServer((request, response) =>
      handler(request, response, () => {
        response.statusCode = 418;
        response.end();
      }),
    );
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it("answers the download from the development server as a file to save", async () => {
    const origin = await devServer();

    const response = await fetch(`${origin}${CONNECTOR_EXTENSION_ROUTE}?v=1`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
    expect(response.headers.get("content-disposition")).toBe(
      `attachment; filename="${CONNECTOR_EXTENSION_FILE}"`,
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await response.arrayBuffer()).equals(built.mcpb)).toBe(
      true,
    );

    const head = await fetch(`${origin}${CONNECTOR_EXTENSION_ROUTE}`, {
      method: "HEAD",
    });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(built.mcpb.length));
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });

  it("answers nothing else", async () => {
    const origin = await devServer();

    const posted = await fetch(`${origin}${CONNECTOR_EXTENSION_ROUTE}`, {
      method: "POST",
    });
    expect(posted.status).toBe(405);
    expect(posted.headers.get("allow")).toBe("GET, HEAD");
    for (const other of [
      "/downloads",
      "/downloads/other.mcpb",
      `${CONNECTOR_EXTENSION_ROUTE}/x`,
      `/x${CONNECTOR_EXTENSION_ROUTE}`,
    ])
      expect((await fetch(`${origin}${other}`)).status).toBe(418);
  });

  it("is answered by a real development server, ahead of the app's pages", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "animama-extension-dev-"));
    roots.push(root);
    writeFileSync(
      path.join(root, "index.html"),
      "<!doctype html><title>Local app</title>",
    );
    const vite = await createViteServer({
      configFile: false,
      root,
      logLevel: "silent",
      // With the fence the real configuration puts first.
      plugins: [
        localDevelopmentRouteFence(),
        connectorExtensionPlugin({ appVersion: VERSION }),
      ],
      optimizeDeps: { noDiscovery: true, include: [] },
      // Vite reads port 0 as unset and would take its default.
      server: { host: "127.0.0.1", port: await closedPort(), strictPort: true },
    });
    try {
      await vite.listen();
      const { port } = vite.httpServer!.address() as AddressInfo;

      const response = await fetch(
        `http://127.0.0.1:${port}${CONNECTOR_EXTENSION_ROUTE}`,
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(
        "application/octet-stream",
      );
      expect(Buffer.from(await response.arrayBuffer()).equals(built.mcpb)).toBe(
        true,
      );
    } finally {
      await vite.close();
    }
  });

  async function builtFiles(mode: string) {
    const root = mkdtempSync(path.join(tmpdir(), "animama-extension-build-"));
    roots.push(root);
    writeFileSync(path.join(root, "main.ts"), "console.log(1);");
    writeFileSync(
      path.join(root, "index.html"),
      '<script type="module" src="/main.ts"></script>',
    );
    const result = await build({
      configFile: false,
      root,
      mode,
      logLevel: "silent",
      plugins: [connectorExtensionPlugin({ appVersion: VERSION })],
      build: { write: false, minify: false },
    });
    if (Array.isArray(result) || !("output" in result))
      throw new Error("expected one build output");
    return result.output;
  }

  it("puts the file into a build where the built app serves it", async () => {
    const output = await builtFiles("production");

    const file = output.find(
      ({ fileName }) => fileName === `downloads/${CONNECTOR_EXTENSION_FILE}`,
    );
    expect(file?.type).toBe("asset");
    expect(
      Buffer.from((file as { source: Uint8Array }).source).equals(built.mcpb),
    ).toBe(true);
  });

  it("leaves the hosted build without one: it has no connector", async () => {
    const output = await builtFiles("hosted");

    expect(output.some(({ fileName }) => fileName.endsWith(".mcpb"))).toBe(
      false,
    );
  });
});
