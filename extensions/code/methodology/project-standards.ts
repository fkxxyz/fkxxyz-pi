import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PROJECT_STANDARDS_SKILL_PATHS = [
  "../../../skills/cclover-project-standards",
].map((path) => fileURLToPath(new URL(path, import.meta.url)));

export default function loadProjectStandardsSkill(pi: ExtensionAPI) {
  pi.on("resources_discover", async () => {
    return {
      skillPaths: PROJECT_STANDARDS_SKILL_PATHS,
    };
  });
}
