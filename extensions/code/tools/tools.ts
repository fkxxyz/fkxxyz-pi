import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getExtensionLoader } from "../../base/extension-loader.ts";

export default async function codeTools(pi: ExtensionAPI) {
	const load = getExtensionLoader(pi).from(import.meta.url).load;

	// Loaded first: it must read the command as the model wrote it, before limit-search prepends its PATH line.
	await load("../../tool-policy/reject-redundant-cd.ts");
	await load("../../tool-policy/limit-search.ts");
	await load("./apply-patch.ts");
	await load("./lsp-tools.ts");
	await load("./read-image.ts");
	await load("../terminal/terminal.ts");
}
