import { afterEach, describe, expect, it } from "bun:test";
import { defaultConvertToLlm } from "@oh-my-pi/pi-agent-core/compaction/messages";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import ompExtension from "../omp.ts";
import { REMOTE_COMPACTION_KIND, REMOTE_COMPACTION_MARKER } from "../src/remote-compaction.ts";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

function registeredHandlers() {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const host: Parameters<typeof ompExtension>[0] = {
		on(name, handler) {
			// The map erases the generic event discriminant, not runtime data.
			handlers.set(name, handler as (event: unknown, ctx: unknown) => unknown);
		},
		pi: {
			convertToLlm(messages) {
				return defaultConvertToLlm(messages as AgentMessage[]);
			},
		},
	};
	ompExtension(host);
	return handlers;
}

const target = {
	id: "gpt-5.4",
	name: "GPT 5.4",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "http://localhost/v1",
	reasoning: true,
	input: ["text", "image"],
	identity: { class: "gpt-5" },
	compat: { strictResponsesPairing: true, supportsImageDetailOriginal: false },
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_000,
};
const priorItem = { type: "compaction", id: "cmp_prior", encrypted_content: "prior" };
const details = { kind: REMOTE_COMPACTION_KIND, item: priorItem };

function context(entries: unknown[] = []) {
	return {
		model: target,
		modelRegistry: {
			find: () => target,
			getApiKey: async () => "N/A",
			resolveModelHeaders: async () => ({ Authorization: "configured" }),
			getApiKeyAndHeaders: async () => { throw new Error("duplicate provider resolution"); },
		},
		sessionManager: { getBranch: () => entries },
		getSystemPrompt: () => ["first prompt", "second prompt"],
	};
}

describe("omp 19.2.1 converter", () => {
	it("uses native OMP message conversion and Responses replay for developer/custom and provider payloads", async () => {
		const handlers = registeredHandlers();
		let request: { input: unknown[] } | undefined;
		globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
			request = JSON.parse(String(init?.body));
			const item = { type: "compaction", id: "cmp_new", encrypted_content: "new" };
			return new Response(`data: ${JSON.stringify({ type: "response.output_item.done", item })}\n\ndata: ${JSON.stringify({ type: "response.completed", response: {} })}\n\n`);
		}) as typeof fetch;
		const native = { type: "message", id: "msg_native", role: "assistant", content: [{ type: "output_text", text: "native answer", annotations: [] }] };
		await handlers.get("session_before_compact")!({
			branchEntries: [{ type: "compaction", summary: REMOTE_COMPACTION_MARKER, details }],
			preparation: {
				firstKeptEntryId: "kept",
				tokensBefore: 1000,
				previousSummary: REMOTE_COMPACTION_MARKER,
				messagesToSummarize: [
					{ role: "developer", content: "developer context", timestamp: 1 },
					{ role: "custom", customType: "note", content: "custom context", display: true, timestamp: 2 },
					{ role: "custom", customType: "hidden", content: "excluded", display: true, excludeFromContext: true, timestamp: 3 },
					{ role: "assistant", api: target.api, provider: target.provider, model: target.id, content: [{ type: "text", text: "fallback answer" }], stopReason: "stop", timestamp: 4, providerPayload: { type: "openaiResponsesHistory", provider: "openai", dt: true, items: [native] } },
				],
				turnPrefixMessages: [{ role: "user", content: "split prefix", timestamp: 5 }],
			},
			signal: new AbortController().signal,
		}, context());
		expect(request?.input.slice(0, 3)).toEqual([
			{ role: "developer", content: "first prompt" },
			{ role: "developer", content: "second prompt" },
			priorItem,
		]);
		const serialized = JSON.stringify(request?.input);
		expect(serialized).toContain("developer context");
		expect(serialized).toContain("custom context");
		expect(serialized).toContain("native answer");
		expect(serialized).toContain("split prefix");
		expect(serialized).not.toContain("fallback answer");
		expect(serialized).not.toContain("excluded");
		expect(serialized).not.toContain(REMOTE_COMPACTION_MARKER);
	});

	it("replaces the actual OMP compaction-summary rendering before a provider request", () => {
		const handlers = registeredHandlers();
		const rendered = defaultConvertToLlm([{ role: "compactionSummary", summary: REMOTE_COMPACTION_MARKER, tokensBefore: 100, timestamp: 0 }]);
		const content = rendered[0].content;
		const payload = {
			input: [{ role: "user", content: typeof content === "string" ? content : content.map(block => ({ type: "input_text", text: block.type === "text" ? block.text : "" })) }],
		};
		const result = handlers.get("before_provider_request")!({ payload }, context([{ type: "compaction", summary: REMOTE_COMPACTION_MARKER, details }]));
		expect(result).toEqual({ input: [priorItem] });
		expect(payload.input[0]).not.toEqual(priorItem);
	});
});
