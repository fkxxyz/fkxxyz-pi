import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getExtensionLoader } from "../base/extension-loader.ts";

export default async function yggdrasilOther(pi: ExtensionAPI) {
	const load = getExtensionLoader(pi).from(import.meta.url).load;

	// This handler intentionally replaces Pi's base prompt. The top-level
	// yggdrasil entrypoint loads the Cclover adapter after this child, so Cclover
	// appends the resolved formal employee activation to the resulting prompt.
	await load("../system-prompt/simplify-system-prompt.ts");
	await load("../cache/anthropic-cache-keepalive.ts");
	await load("../interaction/interaction.ts");
	await load("../code/tools/tools.ts");
	await load("../code/methodology/brainstorming.ts");
	await load("../code/research/research.ts");
	await load("../code/frontend/frontend.ts");
	await load("../code/environment/environment.ts");
	await load("../tool-output/tool-output-limiter.ts");
	await load("../session/auto-session-name.ts");
	await load("../pi-framework/pi-framework-knowledge.ts");
}
