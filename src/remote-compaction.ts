import type { Usage } from "@earendil-works/pi-ai";

export const REMOTE_COMPACTION_KIND = "openai.remote-compaction.v2" as const;
export const REMOTE_COMPACTION_MARKER = "[openai.remote-compaction.v2]" as const;

export interface RemoteCompactionDetails {
	kind: typeof REMOTE_COMPACTION_KIND;
	item: Record<string, unknown>;
}

export interface RemoteCompactionRequest {
	model: string;
	baseUrl: string;
	apiKey?: string;
	headers?: Readonly<Record<string, string>>;
	input: readonly unknown[];
	signal?: AbortSignal;
	fetch?: typeof globalThis.fetch;
}

export interface RemoteCompactionResult {
	item: Record<string, unknown>;
	usage?: Usage;
}

class RemoteCompactionProtocolError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(`OpenAI remote compaction protocol error: ${message}`, options);
		this.name = "RemoteCompactionProtocolError";
	}
}

class RemoteCompactionHttpError extends Error {
	readonly transient: boolean;

	constructor(response: Response, body: string, transient: boolean) {
		const status = `${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
		const detail = body.trim();
		super(`OpenAI remote compaction request failed with HTTP ${status}${detail ? `: ${detail}` : ""}`);
		this.name = "RemoteCompactionHttpError";
		this.transient = transient;
	}
}

class RemoteCompactionTransportError extends Error {
	constructor(error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		super(`OpenAI remote compaction transport error: ${message}`, { cause: error });
		this.name = "RemoteCompactionTransportError";
	}
}

interface ParsedCompactionStream {
	item: Record<string, unknown>;
	usage?: Usage;
}

interface SseEventState {
	event: string;
	data: string[];
}

const TRANSIENT_STATUS_CODES: Readonly<Record<number, true>> = { 408: true, 409: true, 429: true };
const MAX_ATTEMPTS = 3;
const INITIAL_RETRY_DELAY_MS = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasHeader(headers: Readonly<Record<string, string>>, name: string): boolean {
	const expected = name.toLowerCase();
	return Object.keys(headers).some((header) => header.toLowerCase() === expected);
}

function buildHeaders(request: RemoteCompactionRequest): Record<string, string> {
	const headers = { ...request.headers };
	if (!hasHeader(headers, "content-type")) headers["Content-Type"] = "application/json";
	if (!hasHeader(headers, "accept")) headers.Accept = "text/event-stream";
	if (request.apiKey && !hasHeader(headers, "authorization")) {
		headers.Authorization = `Bearer ${request.apiKey}`;
	}
	return headers;
}

function isTransientStatus(status: number): boolean {
	return TRANSIENT_STATUS_CODES[status] === true || (status >= 500 && status <= 599);
}

function isAbort(error: unknown, signal: AbortSignal | undefined): boolean {
	return signal?.aborted === true || (error instanceof Error && error.name === "AbortError");
}

function abortReason(signal: AbortSignal | undefined): unknown {
	if (signal?.reason !== undefined) return signal.reason;
	return new DOMException("The operation was aborted", "AbortError");
}

function asNonNegativeNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function parseUsage(response: Record<string, unknown>): Usage | undefined {
	const rawUsage = response.usage;
	if (!isRecord(rawUsage)) return undefined;

	const inputTokens = asNonNegativeNumber(rawUsage.input_tokens);
	const outputTokens = asNonNegativeNumber(rawUsage.output_tokens);
	const inputDetails = isRecord(rawUsage.input_tokens_details) ? rawUsage.input_tokens_details : undefined;
	const cachedTokens = Math.min(inputTokens, asNonNegativeNumber(inputDetails?.cached_tokens));

	return {
		input: inputTokens - cachedTokens,
		output: outputTokens,
		cacheRead: cachedTokens,
		cacheWrite: 0,
		totalTokens: inputTokens + outputTokens,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		},
	};
}

function formatApiError(value: Record<string, unknown>): string {
	const response = isRecord(value.response) ? value.response : undefined;
	const error = isRecord(value.error)
		? value.error
		: response && isRecord(response.error)
			? response.error
			: value;
	const message = typeof error.message === "string" ? error.message : undefined;
	const code = typeof error.code === "string" ? error.code : undefined;
	if (code && message) return `${code}: ${message}`;
	if (message) return message;
	if (code) return code;
	return JSON.stringify(value);
}

function parseSse(body: string): ParsedCompactionStream {
	let compactionItem: Record<string, unknown> | undefined;
	let completed = false;
	let usage: Usage | undefined;
	const state: SseEventState = { event: "", data: [] };

	const dispatch = (): void => {
		if (state.data.length === 0) {
			state.event = "";
			return;
		}

		const data = state.data.join("\n");
		const eventName = state.event;
		state.event = "";
		state.data = [];
		if (data.trim() === "[DONE]") return;

		let parsed: unknown;
		try {
			parsed = JSON.parse(data);
		} catch (error) {
			throw new RemoteCompactionProtocolError(`malformed JSON event data: ${data}`, { cause: error });
		}

		const parsedType = isRecord(parsed) && typeof parsed.type === "string" ? parsed.type : undefined;
		const eventType = parsedType ?? eventName;
		if (eventName === "error" || eventType === "error" || eventType === "response.failed") {
			const detail = isRecord(parsed) ? formatApiError(parsed) : data;
			throw new RemoteCompactionProtocolError(`API error event: ${detail}`);
		}

		if (eventType === "response.output_item.done") {
			if (!isRecord(parsed) || !isRecord(parsed.item)) {
				throw new RemoteCompactionProtocolError("response.output_item.done event is missing a valid item");
			}
			if (parsed.item.type !== "compaction") return;
			if (compactionItem) {
				throw new RemoteCompactionProtocolError("received more than one completed compaction item");
			}
			compactionItem = parsed.item;
			return;
		}

		if (eventType === "response.completed") {
			if (!isRecord(parsed) || !isRecord(parsed.response)) {
				throw new RemoteCompactionProtocolError("response.completed event is missing a valid response");
			}
			completed = true;
			usage = parseUsage(parsed.response);
		}
	};

	const processLine = (line: string): void => {
		if (line === "") {
			dispatch();
			return;
		}
		if (line.startsWith(":")) return;

		const separator = line.indexOf(":");
		const field = separator === -1 ? line : line.slice(0, separator);
		let value = separator === -1 ? "" : line.slice(separator + 1);
		if (value.startsWith(" ")) value = value.slice(1);
		if (field === "event") state.event = value;
		else if (field === "data") state.data.push(value);
	};

	let lineStart = 0;
	for (let index = 0; index < body.length; index++) {
		const character = body.charCodeAt(index);
		if (character !== 10 && character !== 13) continue;
		processLine(body.slice(lineStart, index));
		if (character === 13 && body.charCodeAt(index + 1) === 10) index++;
		lineStart = index + 1;
	}
	if (lineStart < body.length) processLine(body.slice(lineStart));
	dispatch();

	if (!compactionItem) {
		throw new RemoteCompactionProtocolError("stream ended without a completed compaction item");
	}
	if (!completed) {
		throw new RemoteCompactionProtocolError("stream ended without a response.completed event");
	}
	return { item: compactionItem, usage };
}

async function readResponseBody(response: Response, signal: AbortSignal | undefined): Promise<string> {
	try {
		return await response.text();
	} catch (error) {
		if (isAbort(error, signal)) throw abortReason(signal);
		throw new RemoteCompactionTransportError(error);
	}
}

async function attemptRemoteCompaction(request: RemoteCompactionRequest): Promise<RemoteCompactionResult> {
	if (request.signal?.aborted) throw abortReason(request.signal);
	const fetchImplementation = request.fetch ?? globalThis.fetch;
	const baseUrl = request.baseUrl.replace(/\/+$/, "");
	let response: Response;
	try {
		response = await fetchImplementation(`${baseUrl}/responses`, {
			method: "POST",
			headers: buildHeaders(request),
			body: JSON.stringify({
				model: request.model,
				input: [...request.input, { type: "compaction_trigger" }],
				stream: true,
				store: false,
			}),
			signal: request.signal,
		});
	} catch (error) {
		if (isAbort(error, request.signal)) throw abortReason(request.signal);
		throw new RemoteCompactionTransportError(error);
	}

	const body = await readResponseBody(response, request.signal);
	if (!response.ok) {
		throw new RemoteCompactionHttpError(response, body, isTransientStatus(response.status));
	}
	return parseSse(body);
}

async function waitForRetry(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
	if (signal?.aborted) throw abortReason(signal);
	await new Promise<void>((resolve, reject) => {
		const timeout = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, delayMs);
		const onAbort = (): void => {
			clearTimeout(timeout);
			reject(abortReason(signal));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export async function remoteCompact(request: RemoteCompactionRequest): Promise<RemoteCompactionResult> {
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		try {
			return await attemptRemoteCompaction(request);
		} catch (error) {
			if (isAbort(error, request.signal)) throw error;
			const retryable =
				error instanceof RemoteCompactionTransportError ||
				(error instanceof RemoteCompactionHttpError && error.transient);
			if (!retryable || attempt === MAX_ATTEMPTS) throw error;
			await waitForRetry(INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1), request.signal);
		}
	}
	throw new Error("OpenAI remote compaction exhausted all attempts");
}
