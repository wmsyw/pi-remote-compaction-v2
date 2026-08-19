import type { Api, Message, Model } from "@earendil-works/pi-ai";
import { convertToLlm } from "@earendil-works/pi-coding-agent";

import {
	REMOTE_COMPACTION_KIND,
	REMOTE_COMPACTION_MARKER,
	type RemoteCompactionDetails,
} from "./remote-compaction.js";

const OPENAI_TOOL_CALL_PROVIDERS: ReadonlySet<string> = new Set(["openai"]);
const NON_VISION_USER_IMAGE_PLACEHOLDER = "(image omitted: model does not support images)";
const NON_VISION_TOOL_IMAGE_PLACEHOLDER = "(tool image omitted: model does not support images)";
const COMPACTION_SUMMARY_PREFIX =
	"The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const COMPACTION_SUMMARY_SUFFIX = "\n</summary>";

type AgentMessages = Parameters<typeof convertToLlm>[0];
type ResponsesInput = readonly unknown[];
type AssistantMessage = Extract<Message, { role: "assistant" }>;
type AssistantContent = AssistantMessage["content"][number];

function asResponseCompactionInputItem(details: RemoteCompactionDetails): Record<string, unknown> {
	// `isRemoteCompactionDetails` validates that the opaque item has `type: "compaction"`.
	return details.item;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeSurrogates(text: string): string {
	return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

function shortHash(value: string): string {
	let first = 0xdeadbeef;
	let second = 0x41c6ce57;
	for (let index = 0; index < value.length; index += 1) {
		const character = value.charCodeAt(index);
		first = Math.imul(first ^ character, 2654435761);
		second = Math.imul(second ^ character, 1597334677);
	}
	first =
		Math.imul(first ^ (first >>> 16), 2246822507) ^
		Math.imul(second ^ (second >>> 13), 3266489909);
	second =
		Math.imul(second ^ (second >>> 16), 2246822507) ^
		Math.imul(first ^ (first >>> 13), 3266489909);
	return (second >>> 0).toString(36) + (first >>> 0).toString(36);
}

function normalizeIdPart(value: string): string {
	return value.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64).replace(/_+$/, "");
}

function normalizeToolCallId(
	id: string,
	model: Model<Api>,
	source: Extract<Message, { role: "assistant" }>,
): string {
	if (!OPENAI_TOOL_CALL_PROVIDERS.has(model.provider) || !id.includes("|")) return normalizeIdPart(id);
	const [callId, itemId] = id.split("|");
	const normalizedCallId = normalizeIdPart(callId);
	const foreign = source.provider !== model.provider || source.api !== model.api;
	let normalizedItemId = foreign ? `fc_${shortHash(itemId)}` : normalizeIdPart(itemId);
	if (!normalizedItemId.startsWith("fc_")) normalizedItemId = normalizeIdPart(`fc_${normalizedItemId}`);
	return `${normalizedCallId}|${normalizedItemId}`;
}

interface TextSignature {
	id: string;
	phase?: "commentary" | "final_answer";
}

function parseTextSignature(signature: string | undefined): TextSignature | undefined {
	if (!signature) return undefined;
	if (signature.startsWith("{")) {
		try {
			const parsed: unknown = JSON.parse(signature);
			if (isRecord(parsed) && parsed.v === 1 && typeof parsed.id === "string") {
				const phase =
					parsed.phase === "commentary" || parsed.phase === "final_answer" ? parsed.phase : undefined;
				return phase === undefined ? { id: parsed.id } : { id: parsed.id, phase };
			}
		} catch {
			// Legacy signatures can contain arbitrary text, including a leading brace.
		}
	}
	return { id: signature };
}

function downgradeImages(
	content: readonly ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[],
	placeholder: string,
): { type: "text"; text: string }[] {
	const result: { type: "text"; text: string }[] = [];
	let previousWasPlaceholder = false;
	for (const block of content) {
		if (block.type === "image") {
			if (!previousWasPlaceholder) result.push({ type: "text", text: placeholder });
			previousWasPlaceholder = true;
		} else {
			result.push(block);
			previousWasPlaceholder = block.text === placeholder;
		}
	}
	return result;
}

function convertToolResultOutput(
	model: Model<Api>,
	content: Extract<Message, { role: "toolResult" }>["content"],
): string | readonly Record<string, unknown>[] {
	const text = content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
	const images = content.filter((block) => block.type === "image");
	if (images.length === 0 || !model.input.includes("image")) {
		const fallback =
			text.length > 0 ? text : images.length > 0 ? NON_VISION_TOOL_IMAGE_PLACEHOLDER : "(no tool output)";
		return sanitizeSurrogates(fallback);
	}
	const output: Record<string, unknown>[] = [];
	if (text.length > 0) output.push({ type: "input_text", text: sanitizeSurrogates(text) });
	for (const image of images) {
		output.push({
			type: "input_image",
			detail: "auto",
			image_url: `data:${image.mimeType};base64,${image.data}`,
		});
	}
	return output;
}

function convertResponsesMessages(model: Model<Api>, systemPrompt: string, sourceMessages: Message[]): ResponsesInput {
	const messages: unknown[] = [];
	if (systemPrompt) {
		const supportsDeveloperRole =
			!isRecord(model.compat) || model.compat.supportsDeveloperRole !== false;
		const role = model.reasoning && supportsDeveloperRole ? "developer" : "system";
		messages.push({ role, content: sanitizeSurrogates(systemPrompt) });
	}
	const toolCallIdMap = new Map<string, string>();
	const transformed: Message[] = sourceMessages.map((message): Message => {
		if (message.role !== "assistant") {
			if (message.role === "toolResult") {
				const normalizedId = toolCallIdMap.get(message.toolCallId);
				return normalizedId && normalizedId !== message.toolCallId
					? { ...message, toolCallId: normalizedId }
					: message;
			}
			return message;
		}
		const sameModel = message.provider === model.provider && message.api === model.api && message.model === model.id;
		const content: AssistantContent[] = [];
		for (const block of message.content) {
			if (block.type === "thinking") {
				if (block.redacted) {
					if (sameModel) content.push(block);
					continue;
				}
				if (sameModel && block.thinkingSignature) {
					content.push(block);
					continue;
				}
				if (!block.thinking || block.thinking.trim() === "") continue;
				content.push(sameModel ? block : { type: "text", text: block.thinking });
				continue;
			}
			if (block.type === "text") {
				content.push(sameModel ? block : { type: "text", text: block.text });
				continue;
			}
			let normalized = block;
			if (!sameModel) {
				const id = normalizeToolCallId(block.id, model, message);
				if (id !== block.id) {
					toolCallIdMap.set(block.id, id);
					normalized = { ...block, id };
				}
				if (normalized.thoughtSignature) normalized = { ...normalized, thoughtSignature: undefined };
			}
			content.push(normalized);
		}
		return { ...message, content };
	});
	let pendingToolCalls: { id: string; name: string }[] = [];
	let existingToolResultIds = new Set<string>();
	let messageIndex = 0;
	const insertMissingToolResults = (): void => {
		for (const call of pendingToolCalls) {
			if (!existingToolResultIds.has(call.id)) {
				const [callId] = call.id.split("|");
				messages.push({ type: "function_call_output", call_id: callId, output: "No result provided" });
			}
		}
		pendingToolCalls = [];
		existingToolResultIds = new Set();
	};
	for (const message of transformed) {
		if (message.role === "user") {
			insertMissingToolResults();
			const rawContent =
				typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
			const content = (model.input.includes("image")
				? rawContent
				: downgradeImages(rawContent, NON_VISION_USER_IMAGE_PLACEHOLDER)
			).map((block) =>
				block.type === "text"
					? { type: "input_text", text: sanitizeSurrogates(block.text) }
					: { type: "input_image", detail: "auto", image_url: `data:${block.mimeType};base64,${block.data}` },
			);
			if (content.length > 0) messages.push({ role: "user", content });
		} else if (message.role === "assistant") {
			insertMissingToolResults();
			if (message.stopReason === "error" || message.stopReason === "aborted") {
				messageIndex++;
				continue;
			}
			const sameProviderAndApi = message.provider === model.provider && message.api === model.api;
			const differentModel = sameProviderAndApi && message.model !== model.id;
			let textBlockIndex = 0;
			const calls: { id: string; name: string }[] = [];
			for (const block of message.content) {
				if (block.type === "thinking") {
					if (message.provider === model.provider && message.api === model.api && message.model === model.id && block.thinkingSignature) {
						messages.push(JSON.parse(block.thinkingSignature) as unknown);
					}
				} else if (block.type === "text") {
					const signature = parseTextSignature(block.textSignature);
					const fallbackId =
						textBlockIndex === 0 ? `msg_pi_${messageIndex}` : `msg_pi_${messageIndex}_${textBlockIndex}`;
					textBlockIndex++;
					const id =
						signature?.id === undefined
							? fallbackId
							: signature.id.length > 64
								? `msg_${shortHash(signature.id)}`
								: signature.id;
					messages.push({
						type: "message",
						role: "assistant",
						content: [{ type: "output_text", text: sanitizeSurrogates(block.text), annotations: [] }],
						status: "completed",
						id,
						...(signature?.phase === undefined ? {} : { phase: signature.phase }),
					});
				} else {
					const [callId, rawItemId] = block.id.split("|");
					let itemId: string | undefined = rawItemId;
					if ((differentModel && itemId?.startsWith("fc_")) || !itemId?.startsWith("fc_")) itemId = undefined;
					messages.push({
						type: "function_call",
						...(itemId === undefined ? {} : { id: itemId }),
						call_id: callId,
						name: block.name,
						arguments: JSON.stringify(block.arguments),
						...(message.provider === model.provider &&
							message.api === model.api &&
							message.model === model.id &&
							block.namespace !== undefined
							? { namespace: block.namespace }
							: {}),
					});
					calls.push({ id: block.id, name: block.name });
				}
			}
			if (calls.length > 0) {
				pendingToolCalls = calls;
				existingToolResultIds = new Set();
			}
		} else {
			existingToolResultIds.add(message.toolCallId);
			const [callId] = message.toolCallId.split("|");
			messages.push({
				type: "function_call_output",
				call_id: callId,
				output: convertToolResultOutput(model, message.content),
			});
		}
		messageIndex++;
	}
	insertMissingToolResults();
	return messages;
}

function getTextContent(content: unknown): string | undefined {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content) || content.length === 0) {
		return undefined;
	}

	const text: string[] = [];
	for (const part of content) {
		if (!isRecord(part) || typeof part.text !== "string") {
			return undefined;
		}
		text.push(part.text);
	}
	return text.join("");
}

function responseItemContainsMarker(item: unknown): boolean {
	if (!isRecord(item) || item.role !== "user") {
		return false;
	}

	const text = getTextContent(item.content);
	return (
		text !== undefined &&
		text.startsWith(COMPACTION_SUMMARY_PREFIX) &&
		text.endsWith(COMPACTION_SUMMARY_SUFFIX) &&
		text.includes(REMOTE_COMPACTION_MARKER)
	);
}

export function isGptModelId(id: string): boolean {
	return /^gpt-/i.test(id);
}

export function isRemoteCompactionDetails(value: unknown): value is RemoteCompactionDetails {
	return (
		isRecord(value) &&
		value.kind === REMOTE_COMPACTION_KIND &&
		isRecord(value.item) &&
		value.item.type === "compaction"
	);
}

export function replaceRemoteCompactionMarker<T>(payload: T, details: RemoteCompactionDetails): T;
export function replaceRemoteCompactionMarker(payload: unknown, details: RemoteCompactionDetails): unknown {
	if (!isRecord(payload) || !Array.isArray(payload.input)) {
		return payload;
	}

	const matchingIndexes: number[] = [];
	for (let index = 0; index < payload.input.length; index += 1) {
		if (responseItemContainsMarker(payload.input[index])) {
			matchingIndexes.push(index);
		}
	}

	if (matchingIndexes.length === 0) {
		return payload;
	}
	if (matchingIndexes.length > 1) {
		throw new Error("Remote compaction marker appears in multiple Responses input items");
	}

	const input = payload.input.slice();
	input[matchingIndexes[0]] = details.item;
	return { ...payload, input };
}

export function buildRemoteCompactionInput(
	model: Model<Api>,
	systemPrompt: string,
	messages: AgentMessages,
	priorDetails?: RemoteCompactionDetails,
): ResponsesInput {
	const input = convertResponsesMessages(model, systemPrompt, convertToLlm(messages));

	if (priorDetails === undefined) {
		return input;
	}

	const payload = { input };
	const replaced = replaceRemoteCompactionMarker(payload, priorDetails);
	if (replaced !== payload) {
		return replaced.input;
	}

	const firstItem = input[0];
	const insertAt =
		isRecord(firstItem) && (firstItem.role === "system" || firstItem.role === "developer") ? 1 : 0;
	return [...input.slice(0, insertAt), asResponseCompactionInputItem(priorDetails), ...input.slice(insertAt)];
}
