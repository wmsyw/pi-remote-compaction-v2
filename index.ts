import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { ProviderHeaders } from "@earendil-works/pi-ai";
import {
	buildRemoteCompactionInput,
	isGptModelId,
	isRemoteCompactionDetails,
	replaceRemoteCompactionMarker,
} from "./src/payload.ts";
import {
	REMOTE_COMPACTION_KIND,
	REMOTE_COMPACTION_MARKER,
	remoteCompact,
	type RemoteCompactionDetails,
} from "./src/remote-compaction.ts";

function latestRemoteDetails(ctx: ExtensionContext): RemoteCompactionDetails | undefined {
	const entries = ctx.sessionManager.buildContextEntries();
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type === "compaction" && isRemoteCompactionDetails(entry.details)) {
			return entry.details;
		}
	}
	return undefined;
}

function resolvedHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	if (!headers) return undefined;
	const result: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) {
		if (value !== null) result[name] = value;
	}
	return result;
}


const extension: ExtensionFactory = (pi) => {
	pi.on("session_before_compact", async (event, ctx) => {
		const activeModel = ctx.model;
		if (!activeModel || !isGptModelId(activeModel.id)) return undefined;

		const model = ctx.modelRegistry.find("openai", activeModel.id);
		if (!model || model.api !== "openai-responses") return undefined;

		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (!auth.ok) return undefined;
		const headers = resolvedHeaders(auth.headers);
		const hasConfiguredAuthorization =
			headers !== undefined &&
			Object.keys(headers).some((name) => name.toLowerCase() === "authorization");
		if (!auth.apiKey && !hasConfiguredAuthorization) return undefined;
		const baseUrl = auth.baseUrl ?? model.baseUrl;
		if (!baseUrl) return undefined;

		const priorDetails = latestRemoteDetails(ctx);
		const input = buildRemoteCompactionInput(
			model,
			ctx.getSystemPrompt(),
			event.preparation.messagesToSummarize,
			priorDetails,
		);
		const result = await remoteCompact({
			model: model.id,
			baseUrl,
			apiKey: auth.apiKey,
			headers,
			input,
			signal: event.signal,
		});
		const details: RemoteCompactionDetails = {
			kind: REMOTE_COMPACTION_KIND,
			item: result.item,
		};

		return {
			compaction: {
				summary: REMOTE_COMPACTION_MARKER,
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
				details,
				usage: result.usage,
			},
		};
	});

	pi.on("before_provider_request", (event, ctx) => {
		const activeModel = ctx.model;
		if (!activeModel || !isGptModelId(activeModel.id) || activeModel.api !== "openai-responses") {
			return undefined;
		}
		const details = latestRemoteDetails(ctx);
		if (!details) return undefined;
		const replaced = replaceRemoteCompactionMarker(event.payload, details);
		return replaced === event.payload ? undefined : replaced;
	});
};

export default extension;
