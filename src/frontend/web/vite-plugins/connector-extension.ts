import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import type { Plugin } from "vite";

import { resolveAppVersion } from "./app-version";
import type { MiddlewareServer } from "./local-parakeet-models";

/**
 * Animama's authoring extension for the Claude desktop app, built with the
 * web app and served by it (ADR 0044). A conversation in that app reaches
 * only local programs it runs itself, so the Generate page hands the person
 * this file to install: a `.mcpb`, which is a zip of a manifest, one program
 * the app runs on its own Node (`connector-extension/bridge.cjs`), and the
 * tool list that program carries.
 *
 * The same sources always give the same bytes: nothing in the file says when
 * or where it was built, and it holds no secret.
 */

/** The extension's file name, as the person downloads it. */
export const CONNECTOR_EXTENSION_FILE = "animama-authoring.mcpb";
/** Where the app serves it: in the build output, and from the dev server. */
export const CONNECTOR_EXTENSION_ROUTE = `/downloads/${CONNECTOR_EXTENSION_FILE}`;
/** Where the program is inside the extension, as its manifest names it. */
export const BRIDGE_ENTRY = "server/bridge.js";
/** The program's carried tool list, beside it. */
export const CARRIED_TOOLS_ENTRY = "server/tools.json";

const sourceRoot = new URL("../connector-extension/", import.meta.url);
const readSource = (name: string) =>
  readFileSync(fileURLToPath(new URL(name, sourceRoot)));

/** A version a manifest may carry: the specification asks for semver. */
const SEMVER =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * The extension's version: the app's own, or the release version when the
 * app's is a custom label such as development Compose's `local`.
 */
export function connectorExtensionVersion(appVersion: string): string {
  return SEMVER.test(appVersion) ? appVersion : resolveAppVersion({});
}

/**
 * The extension's manifest (MCPB manifest specification 0.3): the tracked
 * template with the version filled in.
 */
export function connectorExtensionManifest(
  version: string,
): Record<string, unknown> {
  if (!SEMVER.test(version))
    throw new Error(`Not a semantic version for the extension: ${version}`);
  const template = JSON.parse(
    readSource("manifest.template.json").toString("utf8"),
  ) as Record<string, unknown>;
  return { ...template, version };
}

/**
 * A zip of `files` (name and bytes), sorted by name, stored without
 * compression and with a fixed date. Stored entries are the same bytes under
 * every version of Node; deflate's output is not promised to be.
 */
export function storeZip(
  files: readonly (readonly [string, Buffer])[],
): Buffer {
  // 1980-01-01, the earliest date the format can say.
  const DOS_TIME = 0;
  const DOS_DATE = 0x21;
  const sorted = [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, bytes] of sorted) {
    if (!/^[\x20-\x7e]+$/u.test(name) || name.startsWith("/"))
      throw new Error(`Not a plain relative name for a zip: ${name}`);
    const nameBytes = Buffer.from(name, "ascii");
    const checksum = crc32(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(10, 4); // version needed: 1.0, stored files only
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // method: stored
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(bytes.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28); // no extra field
    locals.push(local, nameBytes, bytes);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(10, 4); // made by: 1.0, no system's attributes
    entry.writeUInt16LE(10, 6);
    entry.writeUInt16LE(0, 8);
    entry.writeUInt16LE(0, 10);
    entry.writeUInt16LE(DOS_TIME, 12);
    entry.writeUInt16LE(DOS_DATE, 14);
    entry.writeUInt32LE(checksum, 16);
    entry.writeUInt32LE(bytes.length, 20);
    entry.writeUInt32LE(bytes.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    // No extra field, no comment, disk 0, no attributes.
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);
    offset += local.length + nameBytes.length + bytes.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(sorted.length, 8);
  end.writeUInt16LE(sorted.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/**
 * Build the extension from its tracked sources: the manifest, the program
 * and its carried tool list, and the `.mcpb` that holds the three.
 */
export function buildConnectorExtension(version: string) {
  const manifest = Buffer.from(
    `${JSON.stringify(connectorExtensionManifest(version), null, 2)}\n`,
    "utf8",
  );
  const bridge = readSource("bridge.cjs");
  const tools = readSource("tools.json");
  return {
    manifest,
    bridge,
    tools,
    mcpb: storeZip([
      ["manifest.json", manifest],
      [BRIDGE_ENTRY, bridge],
      [CARRIED_TOOLS_ENTRY, tools],
    ]),
  };
}

/**
 * Answer the extension's download from the development server, built from
 * the sources as they are now.
 */
export function installConnectorExtensionDownload(
  server: MiddlewareServer,
  version: string,
): void {
  server.middlewares.use((request, response, next) => {
    if ((request.url ?? "").split("?", 1)[0] !== CONNECTOR_EXTENSION_ROUTE) {
      next();
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, {
        allow: "GET, HEAD",
        "cache-control": "no-store",
      });
      response.end();
      return;
    }
    const { mcpb } = buildConnectorExtension(version);
    response.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-disposition": `attachment; filename="${CONNECTOR_EXTENSION_FILE}"`,
      "content-length": mcpb.length,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    response.end(request.method === "HEAD" ? undefined : mcpb);
  });
}

/**
 * Serve the extension in development and emit it into a build at
 * `downloads/animama-authoring.mcpb`, where FastAPI serves it with the built
 * app. The hosted build has no connector and gets no extension.
 */
export function connectorExtensionPlugin({
  appVersion,
}: {
  appVersion: string;
}): Plugin {
  const version = connectorExtensionVersion(appVersion);
  let hosted = false;
  return {
    name: "animama-connector-extension",
    configResolved(config) {
      hosted = config.mode === "hosted";
    },
    configureServer(server) {
      if (!hosted) installConnectorExtensionDownload(server, version);
    },
    generateBundle() {
      if (hosted) return;
      this.emitFile({
        type: "asset",
        fileName: CONNECTOR_EXTENSION_ROUTE.slice(1),
        source: buildConnectorExtension(version).mcpb,
      });
    },
  };
}
