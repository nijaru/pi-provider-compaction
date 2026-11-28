import { expect, test } from "bun:test";
import { normalizeContext, type Model, type Tool, type ProviderStreams } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import * as direct from "@earendil-works/pi-ai/api/openai-responses";
import * as azure from "@earendil-works/pi-ai/api/azure-openai-responses";
import * as codex from "@earendil-works/pi-ai/api/openai-codex-responses";
import { capturePreparedRequest, selectCoveredPrefix, serializeInput, summarySlot } from "../replay";

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const grammar: Tool = { name: "edit", description: "Edit", parameters: Type.Object({ input: Type.String() }), constrainedSampling: { type: "grammar", variants: { openai_lark: "start: /.+/" } } };
const strict: Tool = { name: "strict", description: "Strict", parameters: Type.Object({ text: Type.String() }), constrainedSampling: { type: "json_schema", strict: "prefer" } };
for (const [api, adapter] of [["openai-responses", direct], ["azure-openai-responses", azure], ["openai-codex-responses", codex]] as const) {
	for (const mid of [false, true]) test(`${api}: real serializer parity for grammar/strict/IDs/images/thinking/tool changes (mid=${mid})`, async () => {
		const model = { api, provider: api === "openai-responses" ? "openai" : api === "openai-codex-responses" ? "openai-codex" : "azure", id: "fixture", baseUrl: "https://fixture.invalid/v1", name: "Fixture", input: ["text", "image"], reasoning: true, contextWindow: 100000, maxTokens: 4096, cost: usage.cost, compat: { supportsOpenAIGrammarTools: true, supportsMidConvoSystemMessages: mid, supportsAdditionalTools: mid } } as Model<any>;
		const context = normalizeContext({ messages: [
			{ role: "system", content: "forced policy", toolsAdded: [grammar, strict], timestamp: 1 },
			{ role: "user", content: "A", timestamp: 2 },
			{ role: "assistant", api, provider: model.provider, model: model.id, content: [
				// Only the opaque reasoning state may cross; readable thinking is omitted.
				{ type: "thinking", thinking: "raw private thought", thinkingSignature: JSON.stringify({ type: "reasoning", id: "rs_fixture", summary: [{ type: "summary_text", text: "why" }], encrypted_content: "opaque" }) },
				{ type: "thinking", thinking: "signatureless thought" },
				{ type: "toolCall", id: "call id|foreign-item", name: "edit", arguments: { input: "replace text" } },
			], usage, stopReason: "toolUse", timestamp: 3 },
			{ role: "toolResult", toolCallId: "call id|foreign-item", toolName: "edit", content: [{ type: "text", text: "done" }, { type: "image", mimeType: "image/png", data: "AA==" }], isError: false, timestamp: 4 },
			{ role: "system", content: "mid-conversation policy", toolsAdded: [{ ...strict, name: "new_tool" }], timestamp: 5 },
			{ role: "user", content: [{ type: "image", mimeType: "image/png", data: "AA==" }, { type: "text", text: "B" }], timestamp: 6 },
		] });
		let payload: any;
		const key = `a.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } })).toString("base64url")}.c`;
		const result = await (adapter as ProviderStreams).streamSimple(model, context, { apiKey: key, transport: "sse", maxRetries: 0, onPayload(value) { payload = value; throw new Error("fixture-stop-before-network"); }, fetch: (() => { throw new Error("Network must not be called"); }) as any }).result();
		expect(result.stopReason).toBe("error");
		expect(payload).toBeDefined();
		expect(serializeInput(model, context)).toEqual(payload.input);
		expect(payload.input.some((item: any) => item.type === "reasoning" && item.encrypted_content === "opaque")).toBe(true);
		expect(JSON.stringify(payload.input)).not.toContain("raw private thought");
		expect(JSON.stringify(payload.input)).not.toContain("signatureless thought");
		expect(payload.input.some((item: any) => item.type === "custom_tool_call")).toBe(true);
		expect(payload.input.some((item: any) => item.type === "custom_tool_call_output")).toBe(true);
		expect(capturePreparedRequest(model, context, context, payload)).toBeDefined();
		expect(payload.instructions).toBeUndefined();
		expect(payload.input).toContainEqual(expect.objectContaining({ role: "developer", content: expect.stringContaining("forced policy") }));
		const snapshot = capturePreparedRequest(model, context, context, payload)!;
		const split = normalizeContext({ messages: context.messages.slice(0, 3) });
		expect(selectCoveredPrefix(model, snapshot, split)).toBeUndefined();
		// Opaque reasoning state crosses the coverage boundary verbatim.
		const closed = normalizeContext({ messages: context.messages.slice(0, 4) });
		const why: string[] = [];
		const covered = selectCoveredPrefix(model, snapshot, closed, (r) => why.push(r));
		// Mid-convo-capable models must prove the closed boundary; every proof keeps
		// opaque reasoning state verbatim.
		if (mid) expect(covered).toBeDefined();
		if (covered) {
			expect(covered.some((item: any) => item.type === "reasoning" && item.encrypted_content === "opaque")).toBe(true);
		} else {
			// Models that cannot represent the mid-conversation tool change refuse the
			// boundary instead of guessing what the provider kept.
			expect(why).toEqual(["serialized prefix does not match prepared input"]);
		}
	});
}

for (const [api, provider, adapter] of [["openai-responses", "openai", direct], ["openai-codex-responses", "openai-codex", codex]] as const) test(`${api}: effort updates preserve exact history, prefix boundaries and the request-only suffix`, async () => {
	const initialEffort = api === "openai-codex-responses";
	const model = { api, provider, id: "fixture", baseUrl: "https://fixture.invalid/v1", input: ["text"], reasoning: true, compat: { supportsMidConvoEffort: true } } as Model<any>;
	const context = normalizeContext({ systemPrompt: "policy", messages: [
		{ role: "user", content: "A", timestamp: 1 },
		{ role: "assistant", api: model.api, provider: model.provider, model: model.id, providerThinkingLevel: "low", content: [{ type: "text", text: "Answer A" }], usage, stopReason: "stop", timestamp: 2 },
		{ role: "user", content: "B", timestamp: 3 },
	] });
	let payload: any;
	const apiKey = provider === "openai" ? "sk-fixture" : `a.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } })).toString("base64url")}.c`;
	const onPayload = (value: unknown) => { payload = value; throw new Error("fixture-stop-before-network"); };
	await (adapter as ProviderStreams).streamSimple(model, context, { apiKey, transport: "sse", reasoning: "high", onPayload }).result();
	const update = (effort: string) => ({ type: "configuration_update", reasoning: { effort } });
	expect(payload.reasoning.effort).toBe(initialEffort ? "low" : "medium");
	expect(payload.input.filter((item: any) => item.type === "configuration_update")).toEqual(initialEffort ? [update("high")] : [update("low"), update("high")]);
	const snapshot = capturePreparedRequest(model, context, context, payload)!;
	expect(snapshot).toBeDefined();
	const prefix = normalizeContext({ messages: context.messages.slice(0, 3) });
	expect(selectCoveredPrefix(model, snapshot, prefix)).toEqual(payload.input.slice(1, -2));
	// A summary contributes only its user-message item, not the trailing effort for the next reply.
	expect(summarySlot(model, snapshot, normalizeContext({ messages: context.messages.slice(0, 2) }))).toBe(1);
	// Inferring the current effort from the prepared request must not trust arbitrary historical updates.
	const changed = structuredClone(payload);
	if (initialEffort) changed.reasoning.effort = "high";
	else changed.input.find((item: any) => item.type === "configuration_update").reasoning.effort = "high";
	expect(capturePreparedRequest(model, context, context, changed)).toBeUndefined();
	const extra = structuredClone(payload);
	extra.input.at(-1).unexpected = true;
	expect(capturePreparedRequest(model, context, context, extra)).toBeUndefined();
	if (initialEffort) {
		// Pi 1.6 used a fixed top-level effort and explicit history and tail.
		const old = structuredClone(payload);
		old.reasoning.effort = "medium";
		old.input.splice(old.input.findIndex((item: any) => item.role === "assistant"), 0, update("low"));
		const legacy = capturePreparedRequest(model, context, context, old)!;
		expect(legacy.effortBaseline).toBeUndefined();
		expect(selectCoveredPrefix(model, legacy, prefix)).toEqual(old.input.slice(1, -2));

		await codex.streamSimple(model, context, { apiKey, transport: "sse", reasoning: "low", onPayload }).result();
		expect(payload.reasoning.effort).toBe("low");
		expect(payload.input.some((item: any) => item.type === "configuration_update")).toBe(false);
		expect(capturePreparedRequest(model, context, context, payload)).toBeDefined();
		const missingBaseline = structuredClone(payload);
		delete missingBaseline.reasoning;
		expect(capturePreparedRequest(model, context, context, missingBaseline)).toBeUndefined();

		await codex.stream(model, context, { apiKey, transport: "sse", onPayload }).result();
		expect(payload.reasoning.effort).toBe("none");
		expect(payload.input.some((item: any) => item.type === "configuration_update")).toBe(false);
		expect(capturePreparedRequest(model, context, context, payload)?.configurationUpdateEffort).toBeUndefined();
		expect(capturePreparedRequest(model, context, context, payload)).toBeDefined();
	}
});

test("legacy Codex capture requires instructions and preserves exact prefix matching", () => {
	const model = { api: "openai-codex-responses", provider: "openai-codex", id: "fixture", input: ["text"], reasoning: true } as Model<any>;
	const context = normalizeContext({ systemPrompt: "policy", messages: [
		{ role: "user", content: "A", timestamp: 1 },
		{ role: "user", content: "B", timestamp: 2 },
	] });
	const modern = serializeInput(model, context);
	const legacy = { instructions: "policy", input: modern.slice(1) };
	const snapshot = capturePreparedRequest(model, context, context, legacy)!;
	expect(snapshot.legacyCodexPrompt).toBe(true);
	const prefix = normalizeContext({ messages: context.messages.slice(0, 2) });
	expect(selectCoveredPrefix(model, snapshot, prefix)).toEqual(legacy.input.slice(0, 1));
	expect(capturePreparedRequest(model, context, context, { input: legacy.input })).toBeUndefined();
	expect(capturePreparedRequest(model, context, context, { ...legacy, input: legacy.input.slice(1) })).toBeUndefined();
});

test("missing tool result repairs cannot prove a closed coverage boundary", () => {
	const model = { api: "openai-responses", provider: "openai", id: "fixture", baseUrl: "https://fixture.invalid/v1", input: ["text"], reasoning: false } as Model<any>;
	const context = normalizeContext({ messages: [{ role: "user", content: "A", timestamp: 1 }, { role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [{ type: "toolCall", id: "call", name: "edit", arguments: {} }], usage, stopReason: "toolUse", timestamp: 2 }, { role: "user", content: "B", timestamp: 3 }] });
	const snapshot = capturePreparedRequest(model, context, context, { input: serializeInput(model, context) })!;
	expect(selectCoveredPrefix(model, snapshot, normalizeContext({ messages: context.messages.slice(0, 2) }))).toBeUndefined();
	const late = { role: "toolResult", toolCallId: "call", toolName: "edit", content: [{ type: "text", text: "done" }], isError: false, timestamp: 4 } as const;
	const result = { ...late, content: [...late.content] };
	const interrupted = normalizeContext({ messages: [...context.messages, result] });
	const interruptedSnapshot = capturePreparedRequest(model, interrupted, interrupted, { input: serializeInput(model, interrupted) })!;
	expect(JSON.stringify(interruptedSnapshot.portableInput)).toContain("No result provided");
	expect(selectCoveredPrefix(model, interruptedSnapshot, interrupted)).toBeUndefined();
	const uninterrupted = normalizeContext({ messages: [...context.messages.slice(0, 2), result, ...context.messages.slice(2)] });
	const uninterruptedSnapshot = capturePreparedRequest(model, uninterrupted, uninterrupted, { input: serializeInput(model, uninterrupted) })!;
	expect(selectCoveredPrefix(model, uninterruptedSnapshot, uninterrupted)).toBeDefined();
});
