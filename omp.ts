import type { Model } from "@oh-my-pi/pi-ai";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { registerRemoteCompaction, type CompactionHost } from "./src/extension.ts";
import { replaceRemoteCompactionMarker } from "./src/payload.ts";

type ResponsesContext = Parameters<typeof buildResponsesInput>[0]["context"];
type OmpHost = CompactionHost & {
	pi: {
		convertToLlm(messages: unknown[], model?: unknown): ResponsesContext["messages"];
	};
};

export default function extension(omp: OmpHost): void {
	// OMP injects the running SDK through `api.pi`. Do not import upstream Pi
	// (or another installed coding-agent) into its process-wide module registry.
	registerRemoteCompaction(omp, (model, systemPrompt, messages, priorDetails) => {
		// Both host model interfaces describe this registered Responses model;
		// the upstream type only exists at our shared hook boundary.
		const target = model as unknown as Model<"openai-responses">;
		const input = buildResponsesInput({
			model: target,
			context: {
				systemPrompt: typeof systemPrompt === "string" ? [systemPrompt] : [...systemPrompt],
				messages: omp.pi.convertToLlm(messages.slice(), target),
			},
			systemRole: target.reasoning ? "developer" : "system",
			strictResponsesPairing: target.compat.strictResponsesPairing,
			supportsImageDetailOriginal: target.compat.supportsImageDetailOriginal === true,
			nativeHistory: { replay: true, filterReasoning: false },
			includeThinkingSignatures: true,
			repairOrphanOutputs: true,
		});
		if (!priorDetails) return input;
		const payload = { input };
		const replaced = replaceRemoteCompactionMarker(payload, priorDetails);
		if (replaced !== payload) return replaced.input;
		let insertAt = 0;
		while (insertAt < input.length) {
			const item = input[insertAt];
			if (!("role" in item) || (item.role !== "developer" && item.role !== "system")) break;
			insertAt++;
		}
		return [...input.slice(0, insertAt), priorDetails.item, ...input.slice(insertAt)];
	});
}
