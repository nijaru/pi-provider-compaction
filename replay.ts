import type { Model, TranscriptContext } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools, getDeclaredTools, normalizeContext, resolveTranscript } from "@earendil-works/pi-ai";
import { createGrammarToolInputProperties } from "@earendil-works/pi-ai/api/constrained-sampling";
import { prepareResponsesPrompt } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { isObject, type JsonObject, type ResponseItem } from "./protocol";

const TOOL_CALL_PROVIDERS = new Set(["openai", "openai-codex", "opencode"]);
const AZURE_TOOL_CALL_PROVIDERS = new Set([...TOOL_CALL_PROVIDERS, "azure"]);
export const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
export const SNAPSHOT_TTL_MS = 5 * 60_000;

export function equal(left: unknown, right: unknown): boolean {
	return JSON.stringify(left) === JSON.stringify(right);
}

interface RequestLayout {
	configurationUpdateEffort?: string;
	effortBaseline?: "initial";
	legacyCodexPrompt: boolean;
}

/** Validator only. No serialized item from this function is transmitted. */
function serializeRequest(model: Model<any>, context: TranscriptContext, declarations = context, layout: RequestLayout = { legacyCodexPrompt: false }) {
	const compat = model.compat as Record<string, unknown> | undefined;
	const flag = (name: string) => compat?.[name] === true;
	const codex = model.api === "openai-codex-responses";
	const normalized = resolveTranscript(context, flag("supportsMidConvoSystemMessages"));
	const tools = resolveTranscript(declarations, flag("supportsMidConvoSystemMessages"));
	const head = normalized.messages[0];
	// Older Codex adapters put only the initial prompt text in `instructions`.
	// Keep the system message's position and tool declarations for conversion.
	const inputContext = layout.legacyCodexPrompt && head?.role === "system"
		? { ...normalized, messages: [{ ...head, content: "" }, ...normalized.messages.slice(1)] }
		: normalized;
	const { input, requestEffortBaseline } = prepareResponsesPrompt(model, inputContext, model.api === "azure-openai-responses" ? AZURE_TOOL_CALL_PROVIDERS : TOOL_CALL_PROVIDERS, {
		configurationUpdateEffort: layout.configurationUpdateEffort,
		effortBaseline: layout.effortBaseline,
		grammarToolInputProperties: createGrammarToolInputProperties(getDeclaredTools(tools.messages), flag("supportsOpenAIGrammarTools")),
		supportsMidConvoSystemMessages: flag("supportsMidConvoSystemMessages"),
		supportsAdditionalTools: flag("supportsAdditionalTools"),
		supportsToolSearch: flag("supportsToolSearch"),
		toolOptions: {
			...(codex ? { strict: null } : {}),
			supportsStrictMode: (compat?.supportsStrictMode as boolean | undefined) ?? model.api !== "openai-responses",
			supportsOpenAIGrammarTools: flag("supportsOpenAIGrammarTools"),
		},
	});
	return { input: input as unknown as ResponseItem[], requestEffortBaseline };
}

export function serializeInput(model: Model<any>, context: TranscriptContext): ResponseItem[] {
	return serializeRequest(model, context).input;
}

export interface PreparedRequest extends RequestLayout {
	context: TranscriptContext;
	canonical: TranscriptContext;
	payload: JsonObject & { input: ResponseItem[] };
	/** The portable wire input before our sole summary substitution. */
	portableInput: ResponseItem[];
	replacement?: { index: number; count: number };
	createdAt: number;
}

export type CaptureRejection = "unsupported payload shape" | "stateful request" | "snapshot exceeds size limit" | "prepared input differs from serializer";

function reasoningEffort(reasoning: unknown): string | undefined {
	return isObject(reasoning) && typeof reasoning.effort === "string" ? reasoning.effort : undefined;
}

function inlineEffort(item: ResponseItem | undefined): string | undefined {
	return item?.type === "configuration_update" ? reasoningEffort(item.reasoning) : undefined;
}

function matchRequest(model: Model<any>, context: TranscriptContext, payload: JsonObject & { input: ResponseItem[] }): RequestLayout | undefined {
	const codex = model.api === "openai-codex-responses";
	const compat = model.compat;
	const usesUpdates = (model.api === "openai-responses" || codex) && compat && "supportsMidConvoEffort" in compat && compat.supportsMidConvoEffort === true;
	const trailing = usesUpdates ? inlineEffort(payload.input.at(-1)) : undefined;
	const baseline = reasoningEffort(payload.reasoning);
	const offEffort = model.thinkingLevelMap?.off;
	if (codex && usesUpdates && baseline !== undefined) {
		// Pi 1.7 puts the initial effort in reasoning.effort and omits repeated
		// updates. Use the wire's last effective effort, then validate both the
		// baseline and the entire transcript (including placement of updates).
		let effort = baseline;
		for (const item of payload.input) effort = inlineEffort(item) ?? effort;
		const layout = { configurationUpdateEffort: effort, effortBaseline: "initial", legacyCodexPrompt: false } as const;
		const rendered = serializeRequest(model, context, context, layout);
		if (rendered.requestEffortBaseline === baseline && equal(rendered.input, payload.input)) return layout;
		// Pi 1.6 used a fixed baseline with an explicit tail. A full stream
		// with no effort option instead uses the model's off effort and no updates.
		const legacyUpdates = baseline === "medium" && trailing !== undefined;
		const noUpdates = trailing === undefined && model.reasoning && baseline === (offEffort === undefined ? "none" : offEffort);
		if (!legacyUpdates && !noUpdates) return;
	} else if (codex && usesUpdates) {
		// A reasoning model cannot lose its top-level effort unless the adapter
		// actually supports omitting it when reasoning is off.
		if (trailing !== undefined || payload.reasoning !== undefined || (model.reasoning && offEffort !== null)) return;
	}
	const layout = { configurationUpdateEffort: trailing, legacyCodexPrompt: false };
	if (equal(serializeRequest(model, context, context, layout).input, payload.input)) return layout;
	if (codex && typeof payload.instructions === "string" && payload.instructions.length > 0) {
		layout.legacyCodexPrompt = true;
		if (equal(serializeRequest(model, context, context, layout).input, payload.input)) return layout;
	}
}

export function capturePreparedRequest(
	model: Model<any>, context: TranscriptContext, canonical: TranscriptContext, payload: unknown,
	reject: (reason: CaptureRejection) => void = () => {},
): PreparedRequest | undefined {
	if (!isObject(payload) || !Array.isArray(payload.input) || !payload.input.every(isObject)) { reject("unsupported payload shape"); return; }
	// Reject stateful provider requests: coverage must be the complete visible input.
	if (payload.previous_response_id || payload.conversation) { reject("stateful request"); return; }
	if (Buffer.byteLength(JSON.stringify({ context, payload })) > MAX_SNAPSHOT_BYTES) { reject("snapshot exceeds size limit"); return; }
	const prepared = payload as PreparedRequest["payload"];
	const layout = matchRequest(model, context, prepared);
	if (!layout) { reject("prepared input differs from serializer"); return; }
	return { ...layout, context: structuredClone(context), canonical: structuredClone(canonical), payload: structuredClone(prepared), portableInput: structuredClone(prepared.input), createdAt: Date.now() };
}

function promptCount(input: readonly ResponseItem[]): number {
	let count = 0;
	while (input[count]?.role === "system" || input[count]?.role === "developer") count++;
	return count;
}

function serializePrefix(model: Model<any>, snapshot: PreparedRequest, prefix: TranscriptContext): ResponseItem[] {
	if (snapshot.effortBaseline === "initial") {
		// Render history with a distinct validation-only effort. Otherwise deduplication
		// makes a real historical update indistinguishable from a request-only tail.
		const efforts = new Set(prefix.messages.flatMap((msg) => msg.role === "assistant" ? [msg.providerThinkingLevel] : []));
		let marker = "\0";
		while (efforts.has(marker)) marker += "\0";
		const { input } = serializeRequest(model, prefix, snapshot.context, { ...snapshot, configurationUpdateEffort: marker });
		return inlineEffort(input.at(-1)) === marker ? input.slice(0, -1) : input;
	}
	const { input } = serializeRequest(model, prefix, snapshot.context, snapshot);
	// The request-only tail is not historical coverage.
	return snapshot.configurationUpdateEffort === undefined ? input : input.slice(0, -1);
}

/** No open/synthetic tool exchange may cross the coverage boundary. */
export function closedTools(context: TranscriptContext): boolean {
	const pending = new Set<string>();
	for (const message of context.messages) {
		// Pi repairs pending calls before any new user or assistant message.
		// System updates are transparent to that tool-exchange accounting.
		if (pending.size && message.role !== "system" && message.role !== "toolResult") return false;
		if (message.role === "assistant") {
			if (message.stopReason === "error" || message.stopReason === "aborted") return false;
			for (const block of message.content) if (block.type === "toolCall") {
				if (pending.has(block.id)) return false;
				pending.add(block.id);
			}
		} else if (message.role === "toolResult") {
			if (!pending.delete(message.toolCallId)) return false;
		}
	}
	return pending.size === 0;
}

/** Only the head may differ (forced/request-only prompt); conversation mapping is exact. */
function mappedPrefix(snapshot: PreparedRequest, prefix: TranscriptContext): TranscriptContext | undefined {
	if (!equal(snapshot.canonical.messages.slice(0, prefix.messages.length), prefix.messages)) return;
	const head = prefix.messages[0]?.role === "system" ? 1 : 0;
	if (head && snapshot.context.messages[0]?.role !== "system") return;
	if (!equal(snapshot.context.messages.slice(head, prefix.messages.length), prefix.messages.slice(head))) return;
	return normalizeContext({ messages: snapshot.context.messages.slice(0, prefix.messages.length) });
}

export function selectCoveredPrefix(model: Model<any>, snapshot: PreparedRequest, prefix: TranscriptContext, reject: (reason: string) => void = () => {}): ResponseItem[] | undefined {
	if (Date.now() - snapshot.createdAt > SNAPSHOT_TTL_MS) { reject("snapshot expired"); return; }
	if (!closedTools(prefix)) { reject("prefix has an incomplete tool exchange or failed assistant"); return; }
	const mapped = mappedPrefix(snapshot, prefix);
	if (!mapped) { reject("projected prefix differs from request context"); return; }
	const expected = serializePrefix(model, snapshot, mapped);
	if (!equal(snapshot.portableInput.slice(0, expected.length), expected)) { reject("serialized prefix does not match prepared input"); return; }
	const start = promptCount(expected);
	let end = expected.length;
	if (snapshot.replacement) {
		if (snapshot.replacement.index < start || snapshot.replacement.index >= end) { reject("previous native slot is outside covered prefix"); return; }
		end += snapshot.replacement.count - 1;
	}
	if (end <= start) { reject("empty covered prefix"); return; }
	// Source is the prepared request, never the validator's reconstruction.
	return structuredClone(snapshot.payload.input.slice(start, end));
}

/** Exact positional replacement, not a subsequence search or a suffix rebuild. */
export function substituteSummary(
	payload: unknown, index: number, summary: ResponseItem, output: ResponseItem[],
): (JsonObject & { input: ResponseItem[] }) | undefined {
	if (!isObject(payload) || !Array.isArray(payload.input) || !payload.input.every(isObject)) return;
	if (!equal(payload.input[index], summary)) return;
	if (payload.input.filter((item) => equal(item, summary)).length !== 1) return;
	return { ...payload, input: [...payload.input.slice(0, index), ...structuredClone(output), ...payload.input.slice(index + 1)] };
}

/** Pin the one portable-summary slot using the canonical prefix, not text search. */
export function summarySlot(model: Model<any>, snapshot: PreparedRequest, summaryPrefix: TranscriptContext): number | undefined {
	const mapped = mappedPrefix(snapshot, summaryPrefix);
	if (!mapped) return;
	const prefix = serializePrefix(model, snapshot, mapped);
	const index = promptCount(prefix);
	if (prefix.length !== index + 1 || !equal(snapshot.portableInput.slice(0, prefix.length), prefix)) return;
	return index;
}

/** Changes to prompt, tools or model compatibility revoke opaque state. */
export function requestPolicy(model: Model<any>, snapshot: PreparedRequest): unknown {
	return {
		model,
		system: getCurrentSystemPrompt(snapshot.context.messages),
		currentTools: getCurrentTools(snapshot.context.messages),
		declarations: getDeclaredTools(resolveTranscript(snapshot.context, (model.compat as { supportsMidConvoSystemMessages?: boolean } | undefined)?.supportsMidConvoSystemMessages).messages),
		instructions: snapshot.payload.instructions,
		tools: snapshot.payload.tools,
		prompt: snapshot.portableInput.slice(0, promptCount(snapshot.portableInput)),
	};
}
