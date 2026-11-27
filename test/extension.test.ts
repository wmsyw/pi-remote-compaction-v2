import { afterEach, describe, expect, it } from "bun:test";
import type { Model } from "@earendil-works/pi-ai";
import extension from "../index.ts";
import { REMOTE_COMPACTION_KIND, REMOTE_COMPACTION_MARKER } from "../src/remote-compaction.ts";

type Handler = (event: any, ctx: any) => unknown;

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});
function mockFetch(implementation: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): void {
	globalThis.fetch = implementation as unknown as typeof fetch;
}

function registerHandlers(): Record<string, Handler> {
	const handlers: Record<string, Handler> = {};
	extension({
		on(name: string, handler: Handler) {
			handlers[name] = handler;
		},
	} as any);
	return handlers;
}

function model(overrides: Partial<Model<any>> = {}): Model<any> {
	return {
		id: "gpt-5.4",
		name: "GPT 5.4",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://model.example.test/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 32_000,
		...overrides,
	};
}

const compactItem = { type: "compaction", id: "cmp_new", encrypted_content: "opaque-new" };
const priorItem = { type: "compaction", id: "cmp_old", encrypted_content: "opaque-old" };
const details = { kind: REMOTE_COMPACTION_KIND, item: priorItem };

function context(overrides: Record<string, unknown> = {}) {
	const activeModel = model();
	const openAIModel = model();
	return {
		model: activeModel,
		modelRegistry: {
			find: (provider: string, id: string) =>
				provider === "openai" && id === activeModel.id ? openAIModel : undefined,
			getApiKeyAndHeaders: async () => ({
				ok: true,
				apiKey: "configured-key",
				headers: { "X-Organization": "org_1" },
				baseUrl: "https://auth.example.test/custom/",
			}),
		},
		sessionManager: { getBranch: () => [] },
		getSystemPrompt: () => "System prompt",
		...overrides,
	};
}

function compactEvent(overrides: Record<string, unknown> = {}) {
	return {
		type: "session_before_compact",
		preparation: {
			firstKeptEntryId: "kept-exact",
			messagesToSummarize: [{ role: "user", content: "old request", timestamp: 1 }],
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 12_345,
			fileOps: { read: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 1000, keepRecentTokens: 500 },
		},
		branchEntries: [],
		reason: "manual",
		willRetry: false,
		signal: new AbortController().signal,
		...overrides,
	};
}

function successResponse(): Response {
	const body = [
		`data: ${JSON.stringify({ type: "response.output_item.done", item: compactItem })}`,
		`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				usage: { input_tokens: 20, output_tokens: 3, total_tokens: 23 },
			},
		})}`,
	].join("\n\n");
	return new Response(`${body}\n\n`, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

describe("session_before_compact", () => {
	it("enables GPT compaction and reuses resolved OpenAI configuration", async () => {
		const handlers = registerHandlers();
		let requestUrl: string | URL | Request | undefined;
		let requestInit: RequestInit | undefined;
		mockFetch(async (url, init) => {
			requestUrl = url;
			requestInit = init;
			return successResponse();
		});
		const activeModel = model({ provider: "some-active-alias" });
		const openAIModel = model();
		const findCalls: unknown[][] = [];
		const authCalls: unknown[] = [];
		const ctx = context({
			model: activeModel,
			modelRegistry: {
				find(provider: string, id: string) {
					findCalls.push([provider, id]);
					return openAIModel;
				},
				async getApiKeyAndHeaders(value: unknown) {
					authCalls.push(value);
					return {
						ok: true,
						apiKey: "resolved-key",
						headers: { Authorization: "Resolved auth", "X-Organization": "org_42", "X-Removed": null },
						baseUrl: "https://auth.example.test/override/",
					};
				},
			},
		});

		const result = await handlers.session_before_compact(compactEvent(), ctx);

		expect(findCalls).toEqual([["openai", "gpt-5.4"]]);
		expect(authCalls).toEqual([openAIModel]);
		expect(requestUrl).toBe("https://auth.example.test/override/responses");
		const headers = new Headers(requestInit?.headers);
		expect(headers.get("authorization")).toBe("Resolved auth");
		expect(headers.get("x-organization")).toBe("org_42");
		expect(headers.has("x-removed")).toBe(false);
		const body = JSON.parse(String(requestInit?.body));
		expect(body.model).toBe("gpt-5.4");
		expect(body.input[0]).toEqual({ role: "developer", content: "System prompt" });
		expect(body.input.at(-1)).toEqual({ type: "compaction_trigger" });
		expect(result).toEqual({
			compaction: {
				summary: REMOTE_COMPACTION_MARKER,
				firstKeptEntryId: "kept-exact",
				tokensBefore: 12_345,
				details: { kind: REMOTE_COMPACTION_KIND, item: compactItem },
				usage: {
					input: 20,
					output: 3,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 23,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		});
	});

	it("restores the latest active remote item from the compaction event branch", async () => {
		const handlers = registerHandlers();
		let body: any;
		mockFetch(async (_url, init) => {
			body = JSON.parse(String(init?.body));
			return successResponse();
		});
		const entries = [
			{ type: "compaction", details },
			{ type: "message" },
		];
		const event = compactEvent({
			branchEntries: entries,
			preparation: {
				...compactEvent().preparation,
				messagesToSummarize: [
					{
						role: "compactionSummary",
						summary: REMOTE_COMPACTION_MARKER,
						tokensBefore: 10,
						timestamp: 1,
					},
					{ role: "user", content: "new work", timestamp: 2 },
				],
			},
		});
		await handlers.session_before_compact(
			event,
			context({ sessionManager: { getBranch: () => [] } }),
		);
		expect(body.input).toContainEqual(priorItem);
		expect(JSON.stringify(body.input)).not.toContain(REMOTE_COMPACTION_MARKER);
	});

	it("includes the ordinary previous summary and the split-turn prefix without reusing an older remote item", async () => {
		const handlers = registerHandlers();
		let body: { input: unknown[] } | undefined;
		mockFetch(async (_url, init) => {
			body = JSON.parse(String(init?.body));
			return successResponse();
		});
		const event = compactEvent({
			branchEntries: [{ type: "compaction", details }, { type: "compaction", summary: "local checkpoint" }],
			preparation: {
				...compactEvent().preparation,
				previousSummary: "local checkpoint",
				isSplitTurn: true,
				turnPrefixMessages: [{ role: "user", content: "split request", timestamp: 2 }],
			},
		});
		await handlers.session_before_compact(event, context());
		const input = JSON.stringify(body?.input);
		expect(input).toContain("local checkpoint");
		expect(input).toContain("old request");
		expect(input).toContain("split request");
		expect(body?.input).not.toContainEqual(priorItem);
	});

	it("normalizes omp prompt arrays and resolves its complete headers exactly once", async () => {
		const handlers = registerHandlers();
		let body: { input: unknown[] } | undefined;
		let headers: Headers | undefined;
		let resolutions = 0;
		mockFetch(async (_url, init) => {
			body = JSON.parse(String(init?.body));
			headers = new Headers(init?.headers);
			return successResponse();
		});
		const signal = new AbortController().signal;
		const ctx = context({
			getSystemPrompt: () => ["first", "second"],
			modelRegistry: {
				find: () => model(),
				getApiKeyAndHeaders: () => { throw new Error("must not resolve provider headers again"); },
				getApiKey: async () => "N/A",
				resolveModelHeaders: async (_model: unknown, receivedSignal: AbortSignal) => {
					expect(receivedSignal).toBe(signal);
					resolutions++;
					return { Authorization: "configured auth", "X-Model": "dynamic" };
				},
			},
		});
		await handlers.session_before_compact(compactEvent({ signal }), ctx);
		expect(resolutions).toBe(1);
		expect(headers?.get("authorization")).toBe("configured auth");
		expect(headers?.get("x-model")).toBe("dynamic");
		expect(body?.input[0]).toEqual({ role: "developer", content: "first\n\nsecond" });
	});

	it("does not send tombstoned Authorization or omp's keyless sentinel", async () => {
		const handlers = registerHandlers();
		let fetches = 0;
		mockFetch(async () => { fetches++; return successResponse(); });
		for (const auth of [
			{ ok: true, apiKey: "key", headers: { Authorization: null } },
			{ ok: true, apiKey: "N/A" },
		]) {
			const ctx = context({ modelRegistry: { find: () => model(), getApiKeyAndHeaders: async () => auth } });
			expect(await handlers.session_before_compact(compactEvent(), ctx)).toBeUndefined();
		}
		expect(fetches).toBe(0);
	});

	it("falls back locally without fetch for ineligible or unconfigured cases", async () => {
		const handlers = registerHandlers();
		let fetches = 0;
		mockFetch(async () => {
			fetches++;
			return successResponse();
		});

		const cases = [
			context({ model: model({ id: "o4-mini" }) }),
			context({ modelRegistry: { find: () => undefined, getApiKeyAndHeaders: async () => ({ ok: true }) } }),
			context({
				modelRegistry: {
					find: () => model({ api: "openai-completions" }),
					getApiKeyAndHeaders: async () => ({ ok: true }),
				},
			}),
			context({
				modelRegistry: {
					find: () => model(),
					getApiKeyAndHeaders: async () => ({ ok: false, error: "missing auth" }),
				},
			}),
			context({
				modelRegistry: {
					find: () => model({ baseUrl: "" }),
					getApiKeyAndHeaders: async () => ({ ok: true }),
				},
			}),
		];
		for (const ctx of cases) {
			expect(await handlers.session_before_compact(compactEvent(), ctx)).toBeUndefined();
		}
		expect(fetches).toBe(0);
	});

	it("propagates remote HTTP and protocol failures", async () => {
		const handlers = registerHandlers();
		mockFetch(async () => new Response("forbidden", { status: 403 }));
		await expect(handlers.session_before_compact(compactEvent(), context())).rejects.toThrow(/403/);

		mockFetch(async () =>
			new Response('data: {"type":"response.completed","response":{}}\n\n', {
				headers: { "content-type": "text/event-stream" },
			}));
		await expect(handlers.session_before_compact(compactEvent(), context())).rejects.toThrow(/compaction/i);
	});
});

describe("before_provider_request", () => {
	it("replays the latest active compaction item without mutating payload", () => {
		const handlers = registerHandlers();
		const markerInput = {
			role: "user",
			content: [
				{
					type: "input_text",
					text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${REMOTE_COMPACTION_MARKER}\n</summary>`,
				},
			],
		};
		const payload = { model: "gpt-5.4", input: [markerInput, { role: "user", content: "next" }] };
		const snapshot = structuredClone(payload);
		const entries = [
			{ type: "compaction", details },
			{ type: "message", details: { kind: REMOTE_COMPACTION_KIND, item: { id: "wrong" } } },
		];

		const result = handlers.before_provider_request(
			{ type: "before_provider_request", payload },
			context({ sessionManager: { getBranch: () => entries } }),
		);

		expect(payload).toEqual(snapshot);
		if (!result || typeof result !== "object" || !("input" in result)) {
			throw new Error("expected a replacement payload");
		}
		expect(result.input).toEqual([priorItem, { role: "user", content: "next" }]);
	});

	it("does not search past a local compaction, invalid latest compaction, or reset boundary", () => {
		const handlers = registerHandlers();
		const payload = {
			input: [{ role: "user", content: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${REMOTE_COMPACTION_MARKER}\n</summary>` }],
		};
		for (const boundary of [
			{ type: "compaction", summary: "local checkpoint" },
			{ type: "compaction", details: { kind: REMOTE_COMPACTION_KIND, item: null } },
			{ type: "compaction", summary: "local checkpoint", details },
			{ type: "reset_boundary" },
		]) {
			expect(handlers.before_provider_request(
				{ payload },
				context({ sessionManager: { getBranch: () => [{ type: "compaction", details }, boundary] } }),
			)).toBeUndefined();
		}
	});

	it("returns undefined when active details have no marker target", () => {
		const handlers = registerHandlers();
		const payload = { model: "gpt-5.4", input: [{ role: "user", content: "ordinary" }] };
		const result = handlers.before_provider_request(
			{ type: "before_provider_request", payload },
			context({ sessionManager: { getBranch: () => [{ type: "compaction", details }] } }),
		);
		expect(result).toBeUndefined();
	});

	it("returns undefined unless the active model and active entries are eligible", () => {
		const handlers = registerHandlers();
		const payload = {
			input: [
				{
					role: "user",
					content: [
						{
							type: "input_text",
							text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${REMOTE_COMPACTION_MARKER}\n</summary>`,
						},
					],
				},
			],
		};
		const activeEntries = { getBranch: () => [{ type: "compaction", details }] };
		const cases = [
			context({ model: undefined, sessionManager: activeEntries }),
			context({ model: model({ id: "o4-mini" }), sessionManager: activeEntries }),
			context({ model: model({ api: "openai-completions" }), sessionManager: activeEntries }),
			context({ sessionManager: { getBranch: () => [] } }),
			context({
				sessionManager: {
					getBranch: () => [{ type: "message", details }],
				},
			}),
		];
		for (const ctx of cases) {
			expect(handlers.before_provider_request({ type: "before_provider_request", payload }, ctx)).toBeUndefined();
		}
	});
});
