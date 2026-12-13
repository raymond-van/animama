/**
 * The desktop extension file a person installs in the Claude desktop app
 * (decision D29). The command, the connection code and the header a client
 * needs are built by the backend and only shown here: browser code composes
 * no credential header, even as text.
 */

/** Where the app serves the desktop extension from, on its own origin. */
export const CONNECTOR_EXTENSION_PATH = "/downloads/animama-authoring.mcpb";
/** The name the extension file is saved under. */
export const CONNECTOR_EXTENSION_FILENAME = "animama-authoring.mcpb";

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
