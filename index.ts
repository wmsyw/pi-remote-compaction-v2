import { convertToLlm, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { registerRemoteCompaction, type CompactionHost } from "./src/extension.ts";
import { buildRemoteCompactionInput } from "./src/payload.ts";

const extension: ExtensionFactory = (pi) => {
	registerRemoteCompaction(pi as unknown as CompactionHost, (model, systemPrompt, messages, priorDetails) =>
		buildRemoteCompactionInput(
			model,
			typeof systemPrompt === "string" ? systemPrompt : systemPrompt.join("\n\n"),
			messages as Parameters<typeof buildRemoteCompactionInput>[2],
			priorDetails,
			convertToLlm,
		));
};

export default extension;
