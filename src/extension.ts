import type { Api, Model, ProviderHeaders } from "@earendil-works/pi-ai";
import { isGptModelId, isRemoteCompactionDetails, replaceRemoteCompactionMarker } from "./payload.ts";
import {
	REMOTE_COMPACTION_KIND,
	REMOTE_COMPACTION_MARKER,
	remoteCompact,
	type RemoteCompactionDetails,
} from "./remote-compaction.ts";

type HostModel = Model<Api>;
interface BranchEntry {
	type: string;
	details?: unknown;
	summary?: string;
}
interface CompactionPreparation {
	firstKeptEntryId: string;
	messagesToSummarize: readonly unknown[];
	turnPrefixMessages: readonly unknown[];
	previousSummary?: string;
	tokensBefore: number;
}
interface HostAuth {
	ok: boolean;
	apiKey?: string;
	headers?: ProviderHeaders;
	baseUrl?: string;
}
interface HostContext {
	model?: HostModel;
	modelRegistry: {
		find(provider: string, id: string): HostModel | undefined;
		getApiKeyAndHeaders(model: HostModel): Promise<HostAuth>;
		getApiKey?(model: HostModel, sessionId?: string, options?: { signal?: AbortSignal }): Promise<string | undefined>;
		resolveModelHeaders?(model: HostModel, signal?: AbortSignal): Promise<ProviderHeaders | undefined>;
	};
	sessionManager: { getBranch(): readonly BranchEntry[] };
	getSystemPrompt(): string | readonly string[];
}
interface HostEvents {
	session_before_compact: {
		preparation: CompactionPreparation;
		branchEntries: readonly BranchEntry[];
		signal: AbortSignal;
	};
	before_provider_request: { payload: unknown };
}
export interface CompactionHost {
	on<K extends keyof HostEvents>(name: K, handler: (event: HostEvents[K], ctx: HostContext) => unknown): void;
}
export type CompactionInputBuilder = (
	model: HostModel,
	systemPrompt: string | readonly string[],
	messages: readonly unknown[],
	priorDetails?: RemoteCompactionDetails,
) => readonly unknown[];

function latestRemoteDetails(entries: readonly BranchEntry[]): RemoteCompactionDetails | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type === "reset_boundary") return undefined;
		if (entry.type === "compaction") {
			return (entry.summary === undefined || entry.summary === REMOTE_COMPACTION_MARKER) &&
				isRemoteCompactionDetails(entry.details) ? entry.details : undefined;
		}
	}
	return undefined;
}

function resolveHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	if (!headers) return undefined;
	const result: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) {
		if (value !== null) result[name] = value;
	}
	return result;
}

export function registerRemoteCompaction(host: CompactionHost, buildInput: CompactionInputBuilder): void {
	host.on("session_before_compact", async (event, ctx) => {
		const activeModel = ctx.model;
		if (!activeModel || !isGptModelId(activeModel.id)) return undefined;
		const model = ctx.modelRegistry.find("openai", activeModel.id);
		if (!model || model.api !== "openai-responses") return undefined;

		const registry = ctx.modelRegistry;
		// OMP's model resolver includes the provider and model header chain. Its
		// historical facade only resolves provider headers, so do not run both.
		let auth: HostAuth;
		try {
			auth = registry.resolveModelHeaders && registry.getApiKey
				? {
					ok: true,
					apiKey: await registry.getApiKey(model, undefined, { signal: event.signal }),
					headers: await registry.resolveModelHeaders(model, event.signal),
					baseUrl: model.baseUrl,
				}
				: await registry.getApiKeyAndHeaders(model);
		} catch (error) {
			if (event.signal.aborted) throw error;
			return undefined;
		}
		if (!auth.ok) return undefined;
		const headers = resolveHeaders(auth.headers);
		const authorization = Object.entries(auth.headers ?? {}).find(([name]) => name.toLowerCase() === "authorization");
		// A null Authorization header explicitly removes bearer authentication.
		const apiKey = auth.apiKey === "N/A" || authorization ? undefined : auth.apiKey;
		if (!apiKey && !authorization?.[1]) return undefined;
		const baseUrl = auth.baseUrl ?? model.baseUrl;
		if (!baseUrl) return undefined;

		const preparation = event.preparation;
		const priorDetails = latestRemoteDetails(event.branchEntries);
		const previousSummary = preparation.previousSummary;
		const messages = [
			...(!priorDetails && previousSummary ? [{
				role: "compactionSummary",
				summary: previousSummary,
				tokensBefore: preparation.tokensBefore,
				timestamp: 0,
			}] : []),
			...preparation.messagesToSummarize,
			...preparation.turnPrefixMessages,
		];
		const result = await remoteCompact({
			model: model.id,
			baseUrl,
			apiKey,
			headers,
			input: buildInput(model, ctx.getSystemPrompt(), messages, priorDetails),
			signal: event.signal,
		});
		return {
			compaction: {
				summary: REMOTE_COMPACTION_MARKER,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: { kind: REMOTE_COMPACTION_KIND, item: result.item },
				usage: result.usage,
			},
		};
	});

	host.on("before_provider_request", (event, ctx) => {
		const model = ctx.model;
		if (!model || !isGptModelId(model.id) || model.api !== "openai-responses") return undefined;
		const details = latestRemoteDetails(ctx.sessionManager.getBranch());
		if (!details) return undefined;
		const replaced = replaceRemoteCompactionMarker(event.payload, details);
		return replaced === event.payload ? undefined : replaced;
	});
}
