"use strict";

/**
 * The program inside Animama's authoring extension for the Claude desktop app.
 *
 * A conversation in that app runs only local programs that speak the Model
 * Context Protocol (MCP) over their input and output. Animama's connector is
 * an HTTP endpoint on this computer (ADR 0044). This program stands between
 * the two: it reads one JSON-RPC message per line, posts it unchanged to the
 * connector with the connection's token, and writes the connector's JSON
 * answer back as one line.
 *
 * Its one setting is the connection code the person pasted into the
 * extension, `<address>#<token>`, which the app hands over in an environment
 * variable. The token is sent to the loopback address and nowhere else, and
 * is never written anywhere. Only protocol messages go to the output, and
 * only fixed words to the error output: no message, code or token.
 *
 * The app starts this program whether or not Animama is running. So that a
 * conversation is never left waiting, the program answers by itself when the
 * connector does not: the handshake and the tool list from the copy it
 * carries (`tools.json`), and a tool call with one sentence that says what
 * the person has to do.
 *
 * It needs nothing but Node's own modules. The extension holds it as
 * `server/bridge.js`, with no `package.json`, so Node reads it as CommonJS.
 */

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

/** The only address a connection is ever opened to, whatever a code says. */
const LOOPBACK = "127.0.0.1";
/** The connector's one path. */
const CONNECTOR_PATH = "/connector/mcp";
/** Where the app puts the person's connection code (`mcp_config.env` in the manifest). */
const CODE_VARIABLE = "ANIMAMA_CONNECTION_CODE";
/**
 * A connection code: the connector's address, `#`, and the token. Only this
 * exact form is one, so a code can name no other computer, scheme or path.
 */
const CONNECTION_CODE =
  /^http:\/\/127\.0\.0\.1(?::([1-9][0-9]{0,4}))?\/connector\/mcp#([A-Za-z0-9_-]{20,200})$/;

// The backend's own values (`connector_protocol.py` and the connector's body
// limit). `tests/test_generation_connector_extension.py` holds these lines to
// them, so keep each on one line.
const SERVER_NAME = "animama";
const SERVER_TITLE = "Animama authoring";
const STATELESS_VERSION = "2026-07-28";
const HANDSHAKE_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const TOOL_LIST_TTL_MS = 300000;
const REQUEST_MAX_BYTES = 4194304;

const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const SERVER_INFO_KEY = "io.modelcontextprotocol/serverInfo";
const METHOD_NOT_FOUND = -32601;
const UNSUPPORTED_VERSION = -32022;

/** How long the connector has to answer one message. Its own waits end at 20 seconds. */
const TIME_LIMIT_MS = 60000;
/** Four review sheets are about 1 MiB; a larger answer is not the connector's. */
const ANSWER_MAX_BYTES = 16 * 1024 * 1024;
/** A line this long is no message of the protocol; it is passed over up to its end. */
const LINE_MAX_CHARACTERS = 64 * 1024 * 1024;
/** What may be mirrored into a request header: visible ASCII, without spaces. */
const HEADER_TEXT = /^[\x21-\x7e]{1,128}$/;

/**
 * What a tool call is told when the connector gave no answer of the
 * protocol: one sentence for the model, with what to ask of the person.
 */
const SAID = {
  missing:
    "This extension has no connection code yet, so it cannot reach Animama: ask the person to add a connection on Animama's Generate page, under Connections, and paste its code into this extension's setting.",
  refused:
    "This connection to Animama does not work, because it was revoked or the connection code is wrong: ask the person to add a connection on Animama's Generate page, under Connections, and paste its code into this extension's setting.",
  unreachable:
    "Animama is not running, or does not answer at this connection's address: ask the person to open Animama and keep its Generate page open, then call this tool again.",
  busy: "Animama is busy or still starting and did not answer: wait a moment, then call this tool again.",
  too_large:
    "This request is larger than Animama accepts, so it was not sent: send a smaller one.",
};

/** The reason behind an answer of the connector's admission that is no protocol message. */
const REASON_BY_STATUS = {
  401: "refused",
  413: "too_large",
  429: "busy",
  503: "busy",
};

/** What the error output says when the connector's state changes: fixed words only. */
const LOGGED = {
  answering: "Animama is answering",
  missing: "no connection code is set",
  refused: "the connection code was not accepted",
  unreachable: "Animama is not answering",
  busy: "Animama is busy or did not answer in time",
  too_large: "a request was too large to send",
};

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The port and token of a connection code, or null for anything that is not
 * exactly one: `http://127.0.0.1[:port]/connector/mcp#<token>`.
 */
function parseConnectionCode(value) {
  if (typeof value !== "string") return null;
  const match = CONNECTION_CODE.exec(value.trim());
  if (!match) return null;
  const port = match[1] === undefined ? 80 : Number(match[1]);
  return port <= 65535 ? { port, token: match[2] } : null;
}

/**
 * What the extension's setting holds: a connection, nothing yet (also when
 * the app left its placeholder in place), or text that is no connection code.
 */
function readConfiguration(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (text === "" || text.startsWith("${")) return { state: "missing" };
  const connection = parseConnectionCode(text);
  return connection
    ? { state: "ready", ...connection }
    : { state: "malformed" };
}

/** The protocol version a message declares for itself (the stateless form), if any. */
function declaredVersion(message) {
  const params = isRecord(message.params) ? message.params : {};
  const declared = isRecord(params._meta) ? params._meta[VERSION_KEY] : null;
  return declared === undefined ? null : declared;
}

/**
 * The headers the stateless form wants beside the body: the version, the
 * method and a called tool's name, each only when it can be a header.
 */
function mirroredHeaders(message) {
  const declared = declaredVersion(message);
  if (typeof declared !== "string" || !HEADER_TEXT.test(declared)) return {};
  const headers = { "MCP-Protocol-Version": declared };
  const { method } = message;
  if (typeof method !== "string" || !HEADER_TEXT.test(method)) return headers;
  headers["Mcp-Method"] = method;
  const name = isRecord(message.params) ? message.params.name : undefined;
  if (
    method === "tools/call" &&
    typeof name === "string" &&
    HEADER_TEXT.test(name)
  )
    headers["Mcp-Name"] = name;
  return headers;
}

/**
 * Post one message to the connector. Resolves to the status and text of
 * whatever answered, or to why nothing did: `unreachable`, or `busy` when
 * the time limit passed. Never rejects.
 *
 * Node's `http` is used directly: it adds no `Origin` and no `Sec-Fetch-*`
 * header, which the connector refuses, follows no redirect, and with an
 * agent of the bridge's own knows no proxy.
 */
function post(agent, connection, body, headers, timeLimitMs) {
  return new Promise((resolve) => {
    let request;
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (request) request.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ failure: "busy" }), timeLimitMs);
    try {
      request = http.request({
        agent,
        host: LOOPBACK,
        port: connection.port,
        method: "POST",
        path: CONNECTOR_PATH,
        headers: {
          ...headers,
          Authorization: `Bearer ${connection.token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          "Content-Length": body.length,
        },
      });
    } catch {
      finish({ failure: "unreachable" });
      return;
    }
    request.on("response", (response) => {
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > ANSWER_MAX_BYTES) finish({ failure: "unreachable" });
        else chunks.push(chunk);
      });
      response.on("end", () =>
        finish({
          status: response.statusCode,
          text: Buffer.concat(chunks).toString("utf8"),
        }),
      );
      response.on("error", () => finish({ failure: "unreachable" }));
      // An answer cut short: after `end` this changes nothing.
      response.on("close", () => finish({ failure: "unreachable" }));
    });
    request.on("error", () => finish({ failure: "unreachable" }));
    request.end(body);
  });
}

/**
 * The connector's answer to the message with `id`, when `text` is one: a
 * JSON-RPC result or error for that id. An error the connector could give no
 * id is given the message's, so that the client is not left waiting for it.
 */
function protocolAnswer(text, id) {
  let answer;
  try {
    answer = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(answer) || answer.jsonrpc !== "2.0") return null;
  const failed =
    isRecord(answer.error) && typeof answer.error.code === "number";
  if (failed === Object.prototype.hasOwnProperty.call(answer, "result"))
    return null;
  if (answer.id === id) return answer;
  if (answer.id !== null || !failed) return null;
  return typeof id === "string" || typeof id === "number"
    ? { ...answer, id }
    : answer;
}

/**
 * The bridge's own answer to a request the connector did not answer, as the
 * connector itself words the protocol; null for a message that is no
 * request. `own` is what the bridge carries: its version and `tools.json`.
 */
function ownAnswer(message, reason, own) {
  const { id, method } = message;
  if (typeof method !== "string") return null;
  if (typeof id !== "string" && typeof id !== "number") return null;
  const params = isRecord(message.params) ? message.params : {};
  const declared = declaredVersion(message);
  const serverInfo = {
    name: SERVER_NAME,
    title: SERVER_TITLE,
    version: own.version,
  };
  const supported = [STATELESS_VERSION, ...HANDSHAKE_VERSIONS];
  const told = {
    content: [{ type: "text", text: SAID[reason] }],
    isError: true,
  };
  const failed = (code, text, data) => ({
    jsonrpc: "2.0",
    id,
    error:
      data === undefined
        ? { code, message: text }
        : { code, message: text, data },
  });

  if (declared === null && method !== "server/discover") {
    // The handshake form, which clients send today.
    const ok = (result) => ({ jsonrpc: "2.0", id, result });
    switch (method) {
      case "initialize":
        return ok({
          protocolVersion: HANDSHAKE_VERSIONS.includes(params.protocolVersion)
            ? params.protocolVersion
            : HANDSHAKE_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo,
          instructions: own.instructions,
        });
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: own.tools });
      case "tools/call":
        return ok(told);
      default:
        return failed(METHOD_NOT_FOUND, "Method not found");
    }
  }

  // The stateless form: every request names its version, and every result its type.
  if (declared !== STATELESS_VERSION)
    return failed(UNSUPPORTED_VERSION, "Unsupported protocol version", {
      supported,
      // "None" is the connector's own word for a request that names no version.
      requested: declared === null ? "None" : String(declared).slice(0, 32),
    });
  const ok = (result) => ({
    jsonrpc: "2.0",
    id,
    result: { resultType: "complete", ...result },
  });
  switch (method) {
    case "server/discover":
      return ok({
        supportedVersions: supported,
        capabilities: { tools: {} },
        _meta: { [SERVER_INFO_KEY]: serverInfo },
        instructions: own.instructions,
        ttlMs: TOOL_LIST_TTL_MS,
        cacheScope: "private",
      });
    case "tools/list":
      return ok({
        tools: own.tools,
        ttlMs: TOOL_LIST_TTL_MS,
        cacheScope: "private",
      });
    case "tools/call":
      return ok(told);
    default:
      return failed(METHOD_NOT_FOUND, "Method not found");
  }
}

/**
 * The bridge's answers: one line in, the message to write back out, or null
 * when the line needs none (a notification, a client's own response, or
 * text that is no message). It keeps nothing between messages, as the
 * connector keeps nothing: any message may be the first.
 *
 * `configuration` is the extension's setting as `readConfiguration` read it;
 * `carried` the instructions and tools of `tools.json`.
 */
function createBridge({
  configuration,
  version,
  carried,
  timeLimitMs = TIME_LIMIT_MS,
  log = () => undefined,
}) {
  const agent = new http.Agent({ keepAlive: false });
  const own = {
    version,
    instructions: carried.instructions,
    tools: carried.tools,
  };
  /** How the connector last was, so the log says only when that changes. */
  let reach = null;
  const note = (now) => {
    if (now !== reach) log(LOGGED[now]);
    reach = now;
  };

  /** Why the connector gave `message` no answer of the protocol, or that answer. */
  const ask = async (line, message) => {
    if (configuration.state !== "ready")
      return {
        reason: configuration.state === "missing" ? "missing" : "refused",
      };
    const body = Buffer.from(line, "utf8");
    if (body.length > REQUEST_MAX_BYTES) return { reason: "too_large" };
    const outcome = await post(
      agent,
      configuration,
      body,
      mirroredHeaders(message),
      timeLimitMs,
    );
    if (outcome.failure) return { reason: outcome.failure };
    // Taken without an answer: a notification, or a response the client posted.
    if (outcome.status === 202) return { answer: null };
    const answer = protocolAnswer(outcome.text, message.id);
    if (answer) return { answer };
    return { reason: REASON_BY_STATUS[outcome.status] || "unreachable" };
  };

  return {
    async answer(line) {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        message = undefined;
      }
      if (!isRecord(message)) {
        // A batch is no message either: the protocol dropped batches.
        log("a line that is not a message was ignored");
        return null;
      }
      const asked = await ask(line, message);
      if (asked.reason === undefined) {
        note("answering");
        // What answers a message without an id is not for the client.
        return Object.prototype.hasOwnProperty.call(message, "id")
          ? asked.answer
          : null;
      }
      note(asked.reason);
      return ownAnswer(message, asked.reason, own);
    },
  };
}

/**
 * Serve the client over a pair of streams: one message per line in, one per
 * line out, each written whole. Several messages may be with the connector
 * at once, and each answer is written when it comes. Resolves when the
 * input has closed and everything asked before that is answered and
 * written, which is when the program exits.
 */
function runBridge({ input, output, ...options }) {
  const log = options.log || (() => undefined);
  const bridge = createBridge(options);
  const pending = new Set();
  const write = (message) =>
    new Promise((resolve) => {
      if (output.destroyed || output.writableEnded) resolve();
      // A line holds one message: JSON text has no line break of its own.
      else output.write(`${JSON.stringify(message)}\n`, () => resolve());
    });
  const take = (line) => {
    const text = line.trim();
    if (text === "") return;
    const work = bridge
      .answer(text)
      .then((message) => (message === null ? undefined : write(message)))
      // Nothing of a failure is written: it could quote what was sent.
      .catch(() => log("a message could not be answered"))
      .finally(() => pending.delete(work));
    pending.add(work);
  };

  return new Promise((resolve) => {
    let buffered = "";
    /** Whether a line too long to be a message is being passed over, up to its end. */
    let skipping = false;
    input.setEncoding("utf8");
    input.on("data", (chunk) => {
      buffered += chunk;
      let end = buffered.indexOf("\n");
      while (end >= 0) {
        if (skipping) skipping = false;
        else take(buffered.slice(0, end));
        buffered = buffered.slice(end + 1);
        end = buffered.indexOf("\n");
      }
      if (buffered.length > LINE_MAX_CHARACTERS) {
        if (!skipping) log("a line too long to be a message was ignored");
        buffered = "";
        skipping = true;
      }
    });
    const close = () => {
      // What is left is a last message without a line ending.
      if (!skipping) take(buffered);
      buffered = "";
      void Promise.allSettled([...pending]).then(() => resolve());
    };
    input.once("end", close);
    input.once("error", close);
    // The client went away: nothing is left to answer.
    output.once("error", () => resolve());
  });
}

/** The instructions and tools the extension carries beside this program. */
function readCarried(directory) {
  const carried = JSON.parse(
    fs.readFileSync(path.join(directory, "tools.json"), "utf8"),
  );
  if (
    !isRecord(carried) ||
    typeof carried.instructions !== "string" ||
    !Array.isArray(carried.tools)
  )
    throw new Error("tools.json is not the extension's tool list");
  return carried;
}

/** The extension's version, from the manifest it was installed with. */
function extensionVersion(directory) {
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(directory, "..", "manifest.json"), "utf8"),
    );
    if (
      isRecord(manifest) &&
      typeof manifest.version === "string" &&
      /^[0-9A-Za-z.+-]{1,64}$/.test(manifest.version)
    )
      return manifest.version;
  } catch {
    // Run outside an installed extension: the version is not known.
  }
  return "0.0.0";
}

/** Serve the client over this program's input and output until the input closes. */
function main() {
  // The client keeps the error output in a log of its own. A log nobody
  // reads any more must not end the program.
  process.stderr.on("error", () => undefined);
  const log = (text) => {
    process.stderr.write(`animama-authoring: ${text}\n`);
  };
  let carried;
  try {
    carried = readCarried(__dirname);
  } catch {
    log("the extension's tool list could not be read");
    process.exit(1);
  }
  const version = extensionVersion(__dirname);
  const configuration = readConfiguration(process.env[CODE_VARIABLE]);
  log(
    `started, version ${version}, Node ${process.version}, connection code ${configuration.state}`,
  );
  void runBridge({
    input: process.stdin,
    output: process.stdout,
    configuration,
    version,
    carried,
    log,
  }).then(() => process.exit(0));
}

if (require.main === module) main();

module.exports = {
  CODE_VARIABLE,
  SAID,
  createBridge,
  parseConnectionCode,
  readConfiguration,
  runBridge,
};
