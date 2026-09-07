import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getExtensionLoader } from "../base/extension-loader.ts";

export default async function yggdrasil(pi: ExtensionAPI) {
	const load = getExtensionLoader(pi).from(import.meta.url).load;

	// Keep one stable top-level entrypoint while separating the reusable Pi side
	// from the project-specific Cclover adapter.
	await load("./yggdrasil-other.ts");
	await load("/home/fkxxyz/pro/fkxxyz/cclover-yggdrasil/adapters/pi/entrypoint/index.ts");
}
