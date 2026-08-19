import { afterEach, describe, expect, it } from "bun:test";
import { remoteCompact } from "../src/remote-compaction.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});
function mockFetch(implementation: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): void {
	globalThis.fetch = implementation as unknown as typeof fetch;
}

function sseEvent(value: unknown, newline = "\n"): string {
	return `data: ${JSON.stringify(value)}${newline}${newline}`;
}

function streamedResponse(chunks: string[], status = 200): Response {
	const encoder = new TextEncoder();
	return new Response(
		new ReadableStream({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
				controller.close();
			},
		}),
		{ status, headers: { "content-type": "text/event-stream" } },
	);
}

const item = { type: "compaction", id: "cmp_1", encrypted_content: "opaque" };
const usage = {
	input_tokens: 101,
	input_tokens_details: { cached_tokens: 7 },
	output_tokens: 13,
	output_tokens_details: { reasoning_tokens: 5 },
	total_tokens: 114,
};

function successfulSse(newline = "\n"): string {
	return (
		sseEvent({ type: "response.output_item.done", item }, newline) +
		sseEvent({ type: "response.completed", response: { usage } }, newline)
	);
}

function request(overrides: Record<string, unknown> = {}) {
	return {
		model: "gpt-5.4",
		baseUrl: "https://api.example.test/v1/",
		apiKey: "secret",
		input: [{ role: "user", content: "hello" }],
		...overrides,
	} as Parameters<typeof remoteCompact>[0];
}

describe("remoteCompact", () => {
	it("posts the remote compaction v2 payload and parses usage", async () => {
		let calledUrl: string | URL | Request | undefined;
		let calledInit: RequestInit | undefined;
		mockFetch(async (url, init) => {
			calledUrl = url;
			calledInit = init;
			return streamedResponse([successfulSse()]);
		});

		const result = await remoteCompact(request());

		expect(calledUrl).toBe("https://api.example.test/v1/responses");
		expect(calledInit?.method).toBe("POST");
		expect(new Headers(calledInit?.headers).get("authorization")).toBe("Bearer secret");
		expect(new Headers(calledInit?.headers).get("accept")).toContain("text/event-stream");
		expect(JSON.parse(String(calledInit?.body))).toEqual({
			model: "gpt-5.4",
			input: [
				{ role: "user", content: "hello" },
				{ type: "compaction_trigger" },
			],
			stream: true,
			store: false,
		});
		expect(result.item).toEqual(item);
		expect(result.usage).toEqual({
			input: 94,
			output: 13,
			cacheRead: 7,
			cacheWrite: 0,
			totalTokens: 114,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});
	});

	it("preserves configured headers and does not overwrite Authorization", async () => {
		let headers = new Headers();
		mockFetch(async (_url, init) => {
			headers = new Headers(init?.headers);
			return streamedResponse([successfulSse()]);
		});
		await remoteCompact(
			request({
				apiKey: "ignored",
				headers: { Authorization: "Custom token", "X-Organization": "org_1" },
			}),
		);
		expect(headers.get("authorization")).toBe("Custom token");
		expect(headers.get("x-organization")).toBe("org_1");
	});

	it("parses events split across arbitrary chunks", async () => {
		const body = successfulSse();
		mockFetch(async () =>
			streamedResponse([body.slice(0, 1), body.slice(1, 19), body.slice(19, 73), body.slice(73)]));
		expect((await remoteCompact(request())).item).toEqual(item);
	});

	it("accepts CRLF events", async () => {
		mockFetch(async () => streamedResponse([successfulSse("\r\n")]));
		expect((await remoteCompact(request())).item).toEqual(item);
	});

	it("processes a final unterminated SSE event", async () => {
		const body =
			sseEvent({ type: "response.output_item.done", item }) +
			`data: ${JSON.stringify({ type: "response.completed", response: { usage } })}`;
		mockFetch(async () => streamedResponse([body]));
		expect((await remoteCompact(request())).item).toEqual(item);
	});

	it("rejects duplicate compaction items", async () => {
		mockFetch(async () =>
			streamedResponse([
				sseEvent({ type: "response.output_item.done", item }) +
				sseEvent({ type: "response.output_item.done", item: { ...item, id: "cmp_2" } }) +
				sseEvent({ type: "response.completed", response: {} }),
			]));
		await expect(remoteCompact(request())).rejects.toThrow(/more than one|compaction item/i);
	});

	it("rejects a completed response without a compaction item", async () => {
		mockFetch(async () => streamedResponse([sseEvent({ type: "response.completed", response: {} })]));
		await expect(remoteCompact(request())).rejects.toThrow(/compaction/i);
	});

	it("rejects a compaction item without response.completed", async () => {
		mockFetch(async () => streamedResponse([sseEvent({ type: "response.output_item.done", item })]));
		await expect(remoteCompact(request())).rejects.toThrow(/completed/i);
	});

	it("rejects malformed JSON events", async () => {
		mockFetch(async () => streamedResponse(["data: {not json}\n\n"]));
		await expect(remoteCompact(request())).rejects.toThrow(/json|malformed|parse/i);
	});

	it("propagates response.failed and response.error events", async () => {
		for (const event of [
			{ type: "response.failed", response: { error: { message: "remote failed" } } },
			{ type: "error", message: "stream exploded" },
		]) {
			mockFetch(async () => streamedResponse([sseEvent(event)]));
			await expect(remoteCompact(request())).rejects.toThrow(/remote failed|stream exploded/);
		}
	});

	it("retries transport and transient HTTP failures at most twice", async () => {
		for (const status of [408, 409, 429, 500, 502, 503]) {
			let attempts = 0;
			mockFetch(async () => {
				attempts++;
				if (attempts < 3) return new Response("transient", { status });
				return streamedResponse([successfulSse()]);
			});
			expect((await remoteCompact(request())).item).toEqual(item);
			expect(attempts).toBe(3);
		}

		let transportAttempts = 0;
		mockFetch(async () => {
			transportAttempts++;
			throw new TypeError("socket closed");
		});
		await expect(remoteCompact(request())).rejects.toThrow("socket closed");
		expect(transportAttempts).toBe(3);
	});

	it("does not retry deterministic HTTP or protocol failures", async () => {
		let attempts = 0;
		mockFetch(async () => {
			attempts++;
			return new Response("bad request", { status: 400 });
		});
		await expect(remoteCompact(request())).rejects.toThrow(/400/);
		expect(attempts).toBe(1);

		attempts = 0;
		mockFetch(async () => {
			attempts++;
			return streamedResponse(["data: nope\n\n"]);
		});
		await expect(remoteCompact(request())).rejects.toThrow();
		expect(attempts).toBe(1);
	});

	it("respects an already-aborted signal without retrying", async () => {
		const controller = new AbortController();
		controller.abort();
		let attempts = 0;
		mockFetch(async () => {
			attempts++;
			throw new Error("fetch should not run");
		});
		await expect(remoteCompact(request({ signal: controller.signal }))).rejects.toThrow();
		expect(attempts).toBe(0);
	});

	it("passes AbortSignal to fetch and never retries abort failures", async () => {
		const controller = new AbortController();
		let attempts = 0;
		mockFetch(async (_url, init) => {
			attempts++;
			expect(init?.signal).toBe(controller.signal);
			throw new DOMException("Aborted", "AbortError");
		});
		await expect(remoteCompact(request({ signal: controller.signal }))).rejects.toThrow();
		expect(attempts).toBe(1);
	});
});
