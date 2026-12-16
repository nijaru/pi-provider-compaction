import { expect, test } from "bun:test";
import { normalizeContext, type Model, type Tool, type ProviderStreams } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import * as direct from "@earendil-works/pi-ai/api/openai-responses";
import * as azure from "@earendil-works/pi-ai/api/azure-openai-responses";
import * as codex from "@earendil-works/pi-ai/api/openai-codex-responses";

// Load the manifest entrypoint, not source or our validator. `check` builds it
// before testing so its bundled converter must agree with the actual Pi host.
const manifest = await Bun.file(new URL("../package.json", import.meta.url)).json();
const { default: extension } = await import(new URL(`../${manifest.pi.extensions[0]}`, import.meta.url).href);
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const grammar: Tool = { name: "edit", description: "Edit", parameters: Type.Object({ input: Type.String() }), constrainedSampling: { type: "grammar", variants: { openai_lark: "start: /.+/" } } };

for (const [api, adapter] of [["openai-responses", direct], ["azure-openai-responses", azure], ["openai-codex-responses", codex]] as const) {
	for (const mid of [false, true]) for (const crossModel of [false, true]) test(`${api}: built artifact captures ${crossModel ? "cross-model ctc_*" : "same-model fc_* promoted to grammar"} history (mid=${mid})`, async () => {
		const model: Model<any> = { api, provider: api === "openai-responses" ? "openai" : api === "openai-codex-responses" ? "openai-codex" : "azure", id: "fixture", name: "Fixture", baseUrl: "https://fixture.invalid/v1", input: ["text"], reasoning: true, contextWindow: 100000, maxTokens: 1000, cost: usage.cost, compat: { supportsOpenAIGrammarTools: true, supportsMidConvoSystemMessages: mid, supportsAdditionalTools: mid, supportsMidConvoEffort: api !== "azure-openai-responses" } };
		const id = crossModel ? "call_A|ctc_A" : "call_A|fc_A";
		const context = normalizeContext({ systemPrompt: "policy", tools: [grammar], messages: [
			{ role: "user", content: "Edit A", timestamp: 1 },
			{ role: "assistant", provider: model.provider, api, model: crossModel ? "other" : model.id, providerThinkingLevel: "low", content: [{ type: "thinking", thinking: "private thought" }, { type: "toolCall", id, name: "edit", arguments: { input: "A" } }], stopReason: "toolUse", usage, timestamp: 2 },
			{ role: "toolResult", toolCallId: id, toolName: "edit", content: [{ type: "text", text: "OK" }], isError: false, timestamp: 3 },
		] });
		const handlers = new Map<string, Function[]>();
		const commands = new Map<string, any>();
		let registration: any = { id: model.provider, getModels: () => [model], ...(adapter as ProviderStreams) };
		const diagnostics: Array<{ type: string; data: unknown }> = [];
		const branch = context.messages.map((message, i) => ({ type: "message", id: String(i), parentId: i ? String(i - 1) : null, timestamp: "2026-10-04", message }));
		const apiKey = api === "openai-responses" ? "sk-fixture" : `a.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } })).toString("base64url")}.c`;
		const ctx: any = {
			model, cwd: process.cwd(), isProjectTrusted: () => false,
			sessionManager: { getSessionId: () => "fixture", getBranch: () => branch, buildSessionProjection: () => ({ messages: context.messages }) },
			modelRegistry: { getRegisteredNativeProvider: () => registration, getProvider: () => registration, getApiKeyAndHeaders: async () => ({ ok: true, apiKey }), registerProvider: (provider: any) => { registration = provider; } },
			ui: { notify() {} },
		};
		const pi: any = {
			getSettings: () => ({ providerCompaction: { nativeCheckpoints: true } }),
			on: (name: string, handler: Function) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
			registerCommand: (name: string, command: any) => commands.set(name, command),
			appendEntry: (type: string, data: unknown) => diagnostics.push({ type, data }),
			registerProvider: (provider: any) => { registration = provider; },
			events: { on: () => () => {}, emit() {} },
		};
		extension(pi);
		expect(commands.size).toBe(0);
		try {
			for (const handler of handlers.get("session_start") ?? []) await handler({ reason: "new" }, ctx);
			let payload: any;
			const result = await registration.streamSimple(model, context, {
				sessionId: "fixture", apiKey, reasoning: "high", transport: "sse", maxRetries: 0,
				async onPayload(value: any) { await Promise.resolve(); payload = value; return value; },
				fetch: () => { throw new Error("fixture-stop-before-network"); },
			}).result();
			expect(result.stopReason).toBe("error");
			expect(payload).toBeDefined();
			// Assert the host's changed ID behavior without duplicating conversion.
			expect(payload.input.find((item: any) => item.type === "custom_tool_call")).toMatchObject({ call_id: "call_A", name: "edit", input: "A" });
			expect(payload.input.find((item: any) => item.type === "custom_tool_call").id).toBeUndefined();
			expect(payload.input.some((item: any) => item.type === "custom_tool_call_output")).toBe(true);
			expect(JSON.stringify(payload.input)).not.toContain("private thought");
			if (api === "openai-codex-responses") expect(payload.reasoning.effort).toBe(crossModel ? "high" : "low");
			if (api === "openai-responses" || (api === "openai-codex-responses" && !crossModel)) {
				expect(payload.input.at(-1)).toEqual({ type: "configuration_update", reasoning: { effort: "high" } });
			} else expect(payload.input.some((item: any) => item.type === "configuration_update")).toBe(false);
			// A captured request reaches auth revalidation before compaction. If the
			// bundled serializer rejected this host grammar, no snapshot would exist.
			ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: true, apiKey: "rotated-fixture" });
			for (const handler of handlers.get("session_before_compact") ?? []) {
				expect(await handler({ branchEntries: branch, signal: new AbortController().signal, preparation: {} }, ctx)).toBeUndefined();
			}
			for (const handler of handlers.get("session_compact") ?? []) await handler({ compactionEntry: {} }, ctx);
			expect(diagnostics).toContainEqual({ type: "pi-provider-compaction:diagnostic", data: { status: "portable: auth changed since capture" } });
		} finally {
			for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
		}
	});
}
