import { describe, expect, it } from "bun:test";
import type { Model } from "@earendil-works/pi-ai";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import {
	buildRemoteCompactionInput as buildInput,
	isGptModelId,
	isRemoteCompactionDetails,
	replaceRemoteCompactionMarker,
} from "../src/payload.ts";
import {
	REMOTE_COMPACTION_KIND,
	REMOTE_COMPACTION_MARKER,
	type RemoteCompactionDetails,
} from "../src/remote-compaction.ts";

const model = {
	id: "gpt-5.4",
	name: "GPT 5.4",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_000,
} satisfies Model<"openai-responses">;

const details: RemoteCompactionDetails = {
	kind: REMOTE_COMPACTION_KIND,
	item: { type: "compaction", id: "cmp_1", encrypted_content: "opaque" },
};

function buildRemoteCompactionInput(
	target: Parameters<typeof buildInput>[0],
	systemPrompt: string,
	messages: Parameters<typeof buildInput>[2],
	priorDetails?: RemoteCompactionDetails,
) {
	return buildInput(target, systemPrompt, messages, priorDetails, convertToLlm);
}

describe("payload guards", () => {
	it("recognizes only gpt-prefixed model ids case-insensitively", () => {
		for (const id of ["gpt-5.4", "GPT-5", "GpT-custom"]) expect(isGptModelId(id)).toBe(true);
		for (const id of ["gpt5", "xgpt-5", "o4-mini", "", null, 42]) {
			expect(isGptModelId(id as string)).toBe(false);
		}
	});

	it("validates persisted details defensively", () => {
		expect(isRemoteCompactionDetails(details)).toBe(true);
		for (const value of [
			null,
			{},
			{ kind: REMOTE_COMPACTION_KIND },
			{ kind: "old", item: details.item },
			{ kind: REMOTE_COMPACTION_KIND, item: null },
			{ kind: REMOTE_COMPACTION_KIND, item: [] },
		]) {
			expect(isRemoteCompactionDetails(value)).toBe(false);
		}
	});
});

describe("replaceRemoteCompactionMarker", () => {
	it("replaces the single Pi compaction-summary input without mutating the payload", () => {
		const payload = {
			model: "gpt-5.4",
			input: [
				{ role: "developer", content: "system" },
				{
					role: "user",
					content: [
						{
							type: "input_text",
							text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${REMOTE_COMPACTION_MARKER}\n</summary>`,
						},
					],
				},
				{ role: "user", content: [{ type: "input_text", text: "new work" }] },
			],
			stream: true,
		};
		const snapshot = structuredClone(payload);

		const replaced = replaceRemoteCompactionMarker(payload, details) as typeof payload;

		expect(payload).toEqual(snapshot);
		expect(replaced).not.toBe(payload);
		expect(replaced.input).not.toBe(payload.input);
		expect<unknown>(replaced.input).toEqual([
			{ role: "developer", content: "system" },
			details.item,
			{ role: "user", content: [{ type: "input_text", text: "new work" }] },
		]);
		expect(replaced.stream).toBe(true);
	});

	it("returns the original payload for unsupported values and an absent marker, and rejects ambiguous markers", () => {
		for (const payload of [null, [], "payload", {}, { input: [] }, { input: [{ role: "user", content: "plain" }] }]) {
			expect(replaceRemoteCompactionMarker(payload, details)).toBe(payload);
		}

		const marker = {
			role: "user",
			content: [
				{
					type: "input_text",
					text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${REMOTE_COMPACTION_MARKER}\n</summary>`,
				},
			],
		};
		expect(() => replaceRemoteCompactionMarker({ input: [marker, marker] }, details)).toThrow(/multiple|ambiguous/i);
	});

	it("does not replace marker-like ordinary inputs", () => {
		for (const markerLike of [
			{ role: "assistant", content: [{ type: "output_text", text: REMOTE_COMPACTION_MARKER }] },
			{ role: "user", content: REMOTE_COMPACTION_MARKER },
			{
				role: "user",
				content: [
					{ type: "input_text", text: REMOTE_COMPACTION_MARKER },
					{ type: "input_text", text: "another block" },
				],
			},
			{ role: "user", content: [{ type: "input_text", text: `quoted ${REMOTE_COMPACTION_MARKER} text` }] },
		]) {
			const payload = { input: [markerLike] };
			expect(replaceRemoteCompactionMarker(payload, details)).toBe(payload);
		}
	});

	it("recognizes omp's exact summary wrapper but not marker text inside an ordinary summary", () => {
		const ompMarker = { role: "user", content: [{ type: "input_text", text: `Prior model work/tool state available.\nMUST build on prior work; NEVER duplicate prior work.\n\n<summary>\n${REMOTE_COMPACTION_MARKER}\n</summary>` }] };
		expect<unknown>(replaceRemoteCompactionMarker({ input: [ompMarker] }, details).input).toEqual([details.item]);
		const reminder = { type: "input_text", text: "<system-reminder>Fixture cwd</system-reminder>" };
		const combined = { input: [{ role: "user", content: [reminder, ...ompMarker.content] }] };
		expect<unknown>(replaceRemoteCompactionMarker(combined, details).input).toEqual([
			{ role: "user", content: [reminder] },
			details.item,
		]);
		const ordinary = { input: [{ role: "user", content: `The conversation history before this point was compacted into the following summary:\n\n<summary>\nquoted ${REMOTE_COMPACTION_MARKER}\n</summary>` }] };
		expect(replaceRemoteCompactionMarker(ordinary, details)).toBe(ordinary);
	});
});

describe("buildRemoteCompactionInput", () => {
	it("converts Pi messages and includes the system prompt", () => {
		const messages = [
			{ role: "user" as const, content: "hello", timestamp: 1 },
			{
				role: "assistant" as const,
				content: [{ type: "text" as const, text: "world" }],
				api: "openai-responses" as const,
				provider: "openai",
				model: "gpt-5.4",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop" as const,
				timestamp: 2,
			},
		];
		const snapshot = structuredClone(messages);

		const input = buildRemoteCompactionInput(model, "Be precise", messages);

		expect(messages).toEqual(snapshot);
		expect(input).toEqual([
			{ role: "developer", content: "Be precise" },
			{ role: "user", content: [{ type: "input_text", text: "hello" }] },
			{
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: "world", annotations: [] }],
				status: "completed",
				id: "msg_pi_1",
			},
		]);
	});

	it("restores the prior opaque item immediately after the system prompt", () => {
		const messages = [{ role: "user" as const, content: "new work", timestamp: 2 }];
		const input = buildRemoteCompactionInput(model, "system", messages, details);
		expect<unknown>(input).toEqual([
			{ role: "developer", content: "system" },
			details.item,
			{ role: "user", content: [{ type: "input_text", text: "new work" }] },
		]);
	});

	it("inserts the prior opaque item at the start when there is no system prompt", () => {
		const ordinary = [{ role: "user" as const, content: "hello", timestamp: 1 }];
		expect<unknown>(buildRemoteCompactionInput(model, "", ordinary, details)).toEqual([
			details.item,
			{ role: "user", content: [{ type: "input_text", text: "hello" }] },
		]);
	});

	it("uses the current prompt instead of replaying stale Pi 1.6 system-message revisions", () => {
		const input = buildRemoteCompactionInput(model, "current prompt", [
			{ role: "system", content: "stale prompt", timestamp: 0 },
			{ role: "user", content: "continue", timestamp: 1 },
		]);
		expect(input).toEqual([
			{ role: "developer", content: "current prompt" },
			{ role: "user", content: [{ type: "input_text", text: "continue" }] },
		]);
	});

	describe("buildRemoteCompactionInput behavior", () => {
		it("preserves an assistant encrypted thinking signature as a native reasoning item", () => {
			const messages = [
				{ role: "user" as const, content: "continue", timestamp: 1 },
				{
					role: "assistant" as const,
					content: [
						{
							type: "thinking" as const,
							thinking: "",
							thinkingSignature: JSON.stringify({
								type: "reasoning",
								id: "rs_opaque",
								encrypted_content: "opaque-reasoning",
							}),
						},
						{ type: "text" as const, text: "done" },
					],
					api: "openai-responses" as const,
					provider: "openai",
					model: "gpt-5.4",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop" as const,
					timestamp: 2,
				},
			];

			expect<unknown>(buildRemoteCompactionInput(model, "", messages)).toEqual([
				{ role: "user", content: [{ type: "input_text", text: "continue" }] },
				{
					type: "reasoning",
					id: "rs_opaque",
					encrypted_content: "opaque-reasoning",
				},
				{
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "done", annotations: [] }],
					status: "completed",
					id: "msg_pi_1",
					phase: undefined,
				},
			]);
		});

		it("replays text signature ids and phases", () => {
			const messages = [
				{
					role: "assistant" as const,
					content: [
						{
							type: "text" as const,
							text: "final",
							textSignature: JSON.stringify({ v: 1, id: "msg_saved", phase: "final_answer" }),
						},
					],
					api: "openai-responses" as const,
					provider: "openai",
					model: "gpt-5.4",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop" as const,
					timestamp: 1,
				},
			];

			expect<unknown>(buildRemoteCompactionInput(model, "", messages)).toEqual([
				{
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "final", annotations: [] }],
					status: "completed",
					id: "msg_saved",
					phase: "final_answer",
				},
			]);
		});

		it("pairs function calls with matching tool outputs", () => {
			const messages = [
				{
					role: "assistant" as const,
					content: [
						{
							type: "toolCall" as const,
							id: "call_weather|fc_weather",
							name: "get_weather",
							arguments: { city: "Paris" },
						},
					],
					api: "openai-responses" as const,
					provider: "openai",
					model: "gpt-5.4",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse" as const,
					timestamp: 1,
				},
				{
					role: "toolResult" as const,
					toolCallId: "call_weather|fc_weather",
					toolName: "get_weather",
					content: [{ type: "text" as const, text: "sunny" }],
					isError: false,
					timestamp: 2,
				},
			];

			expect<unknown>(buildRemoteCompactionInput(model, "", messages)).toEqual([
				{
					type: "function_call",
					id: "fc_weather",
					call_id: "call_weather",
					name: "get_weather",
					arguments: '{"city":"Paris"}',
				},
				{
					type: "function_call_output",
					call_id: "call_weather",
					output: "sunny",
				},
			]);
		});

		it("converts user image inputs into Responses image parts", () => {
			const messages = [
				{
					role: "user" as const,
					content: [
						{ type: "text" as const, text: "inspect this" },
						{ type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" },
					],
					timestamp: 1,
				},
			];

			expect<unknown>(buildRemoteCompactionInput(model, "", messages)).toEqual([
				{
					role: "user",
					content: [
						{ type: "input_text", text: "inspect this" },
						{ type: "input_image", detail: "auto", image_url: "data:image/png;base64,aGVsbG8=" },
					],
				},
			]);
		});

		it("omits errored assistant messages from replay", () => {
			const messages = [
				{ role: "user" as const, content: "before", timestamp: 1 },
				{
					role: "assistant" as const,
					content: [{ type: "text" as const, text: "partial failure" }],
					api: "openai-responses" as const,
					provider: "openai",
					model: "gpt-5.4",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "error" as const,
					errorMessage: "provider failed",
					timestamp: 2,
				},
				{ role: "user" as const, content: "retry", timestamp: 3 },
			];

			expect<unknown>(buildRemoteCompactionInput(model, "", messages)).toEqual([
				{ role: "user", content: [{ type: "input_text", text: "before" }] },
				{ role: "user", content: [{ type: "input_text", text: "retry" }] },
			]);
		});
	});
});
