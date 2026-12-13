/**
 * What a person gives their agent client to use a new connection (decision
 * D29): one command, one connection code, or an address with a header. Each
 * is built from the connector's address and the connection's token, which the
 * backend returns once. These are instructions for another program, not
 * interface text, so they are the same in every UI Locale.
 */

/** Where the app serves the desktop extension from, on its own origin. */
export const CONNECTOR_EXTENSION_PATH = "/downloads/animama-authoring.mcpb";
/** The name the extension file is saved under. */
export const CONNECTOR_EXTENSION_FILENAME = "animama-authoring.mcpb";

/** The request header a client sends with every call. */
export function connectionHeader(token: string): string {
  return `Authorization: Bearer ${token}`;
}

/** The command that adds the connection to Claude Code, for every project of the person. */
export function claudeCodeCommand(address: string, token: string): string {
  return `claude mcp add --transport http animama ${address} --header "${connectionHeader(token)}" --scope user`;
}

/**
 * The connection code the desktop extension takes as its one setting: the
 * address and the token, joined by `#`.
 */
export function connectionCode(address: string, token: string): string {
  return `${address}#${token}`;
}

/**
 * Start a download of the desktop extension file. It is a same-origin file
 * fetched through a temporary link with a `download` name, as the Library's
 * package export is, which the browser and the desktop app both save as a
 * file instead of opening.
 */
export function downloadConnectorExtension(): void {
  const anchor = document.createElement("a");
  anchor.href = CONNECTOR_EXTENSION_PATH;
  anchor.download = CONNECTOR_EXTENSION_FILENAME;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}
