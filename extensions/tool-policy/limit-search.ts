import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";

export const SEARCH_BIN_DIRECTORY = fileURLToPath(new URL("./search-bin", import.meta.url));

export function prependSearchPath(command: string, directory = SEARCH_BIN_DIRECTORY): string {
  const quotedDirectory = `'${directory.replace(/'/g, "'\\''")}'`;
  return `export PATH=${quotedDirectory}:"$PATH"\n${command}`;
}

export default function limitSearch(pi: ExtensionAPI) {
  pi.on("tool_call", (event) => {
    if (event.toolName !== "bash" || typeof event.input.command !== "string") return;
    event.input.command = prependSearchPath(event.input.command);
  });
}
