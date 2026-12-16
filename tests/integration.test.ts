import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { createProvider, InMemoryCredentialStore, normalizeContext, type Model } from "@earendil-works/pi-ai";
import { createAgentSessionFromServices, createAgentSessionServices, convertToLlm, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension from "../index";
import { STREAM_OBSERVER } from "../provider";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { googleVertexApi } from "@earendil-works/pi-ai/api/google-vertex.lazy";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { azureOpenAIResponsesApi } from "@earendil-works/pi-ai/api/azure-openai-responses.lazy";
import { openAICodexResponsesApi } from "@earendil-works/pi-ai/api/openai-codex-responses.lazy";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const checkpoint = { type: "compaction", encrypted_content: "native-prefix" };
const usage = { input_tokens: 20, output_tokens: 4, total_tokens: 24 };
function completion(text: string, cached = false, truncated = false, cachedTokens = 15): Response {
	const item = { type: "message", id: "msg_fixture", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
	const response = { id: "resp_fixture", status: truncated ? "incomplete" : "completed", ...(truncated ? { incomplete_details: { reason: "max_output_tokens" } } : {}), output: [item], usage: cached ? { ...usage, input_tokens: cachedTokens + 5, total_tokens: cachedTokens + 9, input_tokens_details: { cached_tokens: cachedTokens } } : usage };
	const events = [
		{ type: "response.created", response: { ...response, status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
		{ type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
		{ type: "response.output_text.done", output_index: 0, content_index: 0, text },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response },
	];
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}
async function loadExternalExtension(path: string): Promise<(pi: ExtensionAPI, options?: { configPath: string }) => void> {
	// Extracted packages need the same host bindings Pi supplies at runtime.
	const built = await Bun.build({ entrypoints: [path], target: "bun", packages: "external", plugins: [{ name: "pi-host-bindings", setup(build) { build.onResolve({ filter: /^@earendil-works\// }, ({ path }) => ({ path: import.meta.resolve(path), external: true })); } }] });
	if (!built.success) throw new Error(`Could not load extension fixture: ${path}`);
	return (await import(`data:text/javascript;base64,${Buffer.from(await built.outputs[0]!.text()).toString("base64")}`)).default;
}

async function fixture(options: { hooks?: (pi: ExtensionAPI) => void; hooksFirst?: boolean; firstHooks?: (pi: ExtensionAPI) => void; flagValues?: Map<string, string | boolean>; nativeFailure?: boolean; invalidNative?: boolean; mixedApis?: boolean; api?: string; thinking?: boolean; fastFactory?: (pi: ExtensionAPI) => void; legacy?: boolean; fastLast?: boolean; cached?: boolean; cacheTtl?: number; settings?: Record<string, unknown>; beforeReply?: (body: any, signal?: AbortSignal | null) => void | Response | Promise<void | Response>; builtin?: string; summaryLength?: boolean; minimumSummaryTokens?: number; cost?: Model<any>["cost"]; seed?: (manager: SessionManager, model: Model<any>) => void } = {}) {
	const directory = await mkdtemp(join(tmpdir(), "provider-compaction-fixture-"));
	const requests: { url: string; body: any; headers: Headers }[] = [];
	const authControl: { key: string; beforeResolve?: () => void; beforeNative?: () => void } = { key: "fixture" };
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		if (!url.startsWith("https://fixture.invalid/") && !(options.fastFactory && url.startsWith("https://chatgpt.com/backend-api/codex/"))) throw new Error(`Unexpected fixture network: ${url}`);
		const headers = new Headers(init?.headers);
		const body = JSON.parse(headers.get("content-encoding") === "zstd" ? zstdDecompressSync(init!.body as Uint8Array).toString() : String(init?.body));
		requests.push({ url, body, headers: new Headers(init?.headers) });
		if (new URL(url).pathname.endsWith("/compact")) authControl.beforeNative?.();
		if (new URL(url).pathname.endsWith("/compact")) return options.nativeFailure ? Response.json({ error: { message: "fixture failure" } }, { status: 400 }) : Response.json({ output: options.invalidNative ? [] : [checkpoint], usage });
		if (body.input?.some((item: any) => item.type === "compaction_trigger")) {
			const response = { id: "resp_native", status: "completed", output: options.invalidNative ? [] : [checkpoint], usage };
			return new Response(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`, { headers: { "content-type": "text/event-stream" } });
		}
		const override = await options.beforeReply?.(body, init?.signal);
		if (override instanceof Response) return override;
		if (options.api === "openai-completions" && !body.input) {
			const chunks = [{ choices: [{ index: 0, delta: { role: "assistant", content: "Portable summary fixture" }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24, prompt_tokens_details: { cached_tokens: options.cached ? 15 : 0 } } }];
			return new Response(chunks.map((chunk) => `data: ${JSON.stringify({ id: "chatcmpl_fixture", model: "fixture", ...chunk })}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
		}
		if (options.api === "anthropic-messages") {
			const events = [{ type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", model: "fixture", content: [], usage: { input_tokens: 5, output_tokens: 0, cache_read_input_tokens: options.cached ? 15 : 0 } } }, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Portable summary fixture" } }, { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } }, { type: "message_stop" }];
			return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
		}
		if (Array.isArray(body.contents)) {
			const chunk = { candidates: [{ content: { role: "model", parts: [{ text: "Portable summary fixture" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 4, totalTokenCount: 24, cachedContentTokenCount: options.cached ? 15 : 0 } };
			return new Response("data: " + JSON.stringify(chunk) + "\n\n", { headers: { "content-type": "text/event-stream" } });
		}
		const summary = JSON.stringify(body).includes("Write a portable context checkpoint");
		const cap = body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens;
		const truncated = options.summaryLength && JSON.stringify(body).includes("retained-boundary") || summary && options.minimumSummaryTokens !== undefined && typeof cap === "number" && cap < options.minimumSummaryTokens;
		return completion("Portable summary fixture", options.cached, truncated);
	}) as typeof fetch;
	const model: Model<any> = { provider: options.builtin ?? (options.fastFactory ? "openai-codex" : "fixture"), api: options.api ?? "openai-responses", id: options.fastFactory ? "gpt-6.1-sol" : "fixture", name: "Fixture", baseUrl: options.fastFactory ? "https://chatgpt.com/backend-api" : "https://fixture.invalid/v1", reasoning: options.thinking ?? false, ...(options.cacheTtl ? { promptCache: { short: options.cacheTtl, long: options.cacheTtl * 2 } } : {}), compat: { supportsMidConvoEffort: options.thinking ?? false }, input: ["text", "image"], contextWindow: 100000, maxTokens: 4096, cost: options.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
	const credentials = new InMemoryCredentialStore();
	if (options.builtin || options.mixedApis) await credentials.modify(model.provider, async () => ({ type: "api_key", key: "fixture" }));
	const modelsPath = options.mixedApis ? join(directory, "models.json") : null;
	if (modelsPath) await writeFile(modelsPath, JSON.stringify({ providers: { [model.provider]: { models: [{ id: "aux-responses", api: "openai-responses", contextWindow: model.contextWindow, maxTokens: model.maxTokens, cost: model.cost }] } } }));
	const runtime = await ModelRuntime.create({ credentials, modelsPath, modelsStorePath: join(directory, "models-cache.json"), refreshOnCreate: false });
	const provider = createProvider({ id: model.provider, name: "Fixture", baseUrl: model.baseUrl, models: [model], api: options.api === "openai-completions" ? openAICompletionsApi() : options.api === "anthropic-messages" ? anthropicMessagesApi() : options.api === "google-generative-ai" ? googleGenerativeAIApi() : options.api === "google-vertex" ? googleVertexApi() : options.api === "azure-openai-responses" ? azureOpenAIResponsesApi() : options.api === "openai-codex-responses" ? openAICodexResponsesApi() : openAIResponsesApi(), auth: { apiKey: { name: "Fixture", login: async () => ({ type: "api_key", key: "fixture" }), resolve: async () => { authControl.beforeResolve?.(); return ({ auth: { apiKey: options.api === "openai-codex-responses" ? `a.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } })).toString("base64url")}.c` : authControl.key, headers: { "x-deleted": null } }, source: "fixture" }); } } } });
	const legacyStream = provider.streamSimple.bind(provider);
	if (options.fastFactory) runtime.registerProvider(model.provider, { api: model.api, baseUrl: model.baseUrl, apiKey: `a.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } })).toString("base64url")}.c`, models: [model] });
	else if (options.legacy) runtime.registerProvider(model.provider, { api: model.api, baseUrl: model.baseUrl, apiKey: "fixture", models: [model], streamSimple: legacyStream });
	else if (!options.builtin) runtime.registerNativeProvider(provider);
	const hybrid = { providerCompaction: { nativeCheckpoints: true } };
	const settings = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 40, reserveTokens: 1000 }, cacheWarming: "off", ...hybrid, ...options.settings });
	const manager = SessionManager.inMemory(directory);
	options.seed?.(manager, model);
	const hooks = options.hooks ? [options.hooks] : [];
	const services = await createAgentSessionServices({
		cwd: directory, agentDir: directory, settingsManager: settings, modelRuntime: runtime, extensionFlagValues: options.flagValues,
		resourceLoaderOptions: {
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, systemPrompt: "Fixture policy",
			extensionFactories: [...(options.firstHooks ? [options.firstHooks] : []), ...(options.fastFactory && !options.fastLast ? [options.fastFactory] : []), ...(options.hooksFirst ? hooks : []), extension, ...(options.fastFactory && options.fastLast ? [options.fastFactory] : []), ...(!options.hooksFirst ? hooks : [])],
		},
	});
	const { session } = await createAgentSessionFromServices({ services, model, thinkingLevel: options.thinking ? "low" : undefined, sessionManager: manager, tools: [] });
	const errors: unknown[] = [];
	await session.bindExtensions({ onError: (error) => errors.push(error) });
	return { session, manager, requests, errors, runtime, provider, legacyStream, authControl, async close() { session.dispose(); await rm(directory, { recursive: true, force: true }); } };
}

describe("Pi runner + real Responses adapter", () => {
	test.each([[true, true], [true, false], [false, true]] as const)("combined compaction cost retains provenance only when both parts are billed (%s, %s)", async (first, second) => {
		const flags: boolean[] = [];
		let priced = 0;
		const f = await fixture({ hooks(pi) {
			let lease: { remove(): void } | undefined;
			pi.on("session_start", (_event, context) => {
				pi.events.emit("pi-provider-compaction:observe-usage", {
					context, model: context.model,
					priceFor: (target: unknown) => (_timestamp: number, value: import("@earendil-works/pi-ai").Usage) => {
						if (!flags.length) return;
						expect(target).toMatchObject({ provider: "fixture", id: "fixture", api: "openai-responses", baseUrl: "https://fixture.invalid/v1", cost: { input: 0 } });
						value.cost.totalFromProvider = flags.shift()!;
						value.cost.total = 0.25;
						priced++;
					},
					respond(value: typeof lease) { lease = value; },
				});
			});
			pi.on("session_shutdown", () => { lease?.remove(); });
		} });
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			flags.push(first, second);
			const result = await f.session.compact();
			expect(priced).toBe(2);
			expect(result.usage?.cost).toMatchObject({ total: 0.5, totalFromProvider: first && second });
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
	test.each([false, true])("SDK-scoped generic policy suppresses native requests in either extension order (companion first=%s)", async (hooksFirst) => {
		let genericCompactions = 0;
		const f = await fixture({
			hooksFirst, flagValues: new Map([["compaction-model", "fixture/summary"]]),
			hooks(pi) {
				pi.registerFlag("compaction-model", { description: "Fixture generic model", type: "string" });
				pi.events.on("pi-compactor:resolve-model-policy", (request: any) => {
					request.respond(pi.getFlag("compaction-model") === "fixture/summary");
				});
				pi.on("session_before_compact", (event) => {
					expect(pi.getFlag("compaction-model")).toBe("fixture/summary");
					genericCompactions++;
					return { compaction: { summary: "Selected generic model", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } };
				});
			},
		});
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const requestsBefore = f.requests.length;
			const result = await f.session.compact();
			expect(result.summary).toBe("Selected generic model");
			expect(genericCompactions).toBe(1);
			expect(f.requests).toHaveLength(requestsBefore);
			expect(result.details).toBeUndefined();
		} finally { await f.close(); }
	});

	test("standalone policy suppression identifies its source without exposing selectors", async () => {
		const previous = process.env.PI_COMPACTOR_AGENT_DIR;
		let query: (() => any) | undefined;
		const f = await fixture({ hooks(pi) { pi.on("agent_settled", (_event, context) => {
			query = () => { let state: any; pi.events.emit("pi-provider-compaction:cache-state", { context, respond: (value: any) => { state = value; } }); return state; };
		}); } });
		try {
			process.env.PI_COMPACTOR_AGENT_DIR = f.manager.getCwd();
			await writeFile(join(f.manager.getCwd(), "compaction-policy.json"), JSON.stringify({ models: ["PRIVATE_SELECTOR"] }));
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const reason = "explicit compaction model takes precedence (agent compaction-policy.json)";
			expect(query!()).toMatchObject({ available: false, reason });
			await f.session.compact();
			const diagnostics = f.manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "pi-provider-compaction:diagnostic");
			expect(diagnostics.at(-1)).toMatchObject({ data: { status: `portable: ${reason}` } });
			expect(JSON.stringify(diagnostics)).not.toContain("PRIVATE_SELECTOR");
			expect(f.requests.some((request) => request.url.endsWith("/compact"))).toBe(false);
			expect(f.errors).toEqual([]);
		} finally {
			if (previous === undefined) delete process.env.PI_COMPACTOR_AGENT_DIR;
			else process.env.PI_COMPACTOR_AGENT_DIR = previous;
			await f.close();
		}
	});
	test.each([false, true])("bare SDK disposal retires the observer before another session uses the runtime (legacy=%s)", async (legacy) => {
		const f = await fixture({ legacy });
		try {
			await f.session.prompt("Capture the owning session");
			if (legacy) expect(f.runtime.getRegisteredProviderConfig("fixture")!.streamSimple).not.toBe(f.legacyStream);
			else expect(f.runtime.getRegisteredNativeProvider("fixture")).not.toBe(f.provider);
			f.session.dispose();
			if (legacy) expect(f.runtime.getRegisteredProviderConfig("fixture")!.streamSimple).toBe(f.legacyStream);
			else expect(f.runtime.getRegisteredNativeProvider("fixture")).toBe(f.provider);
			let callerPayload = false;
			const result = await f.runtime.streamSimple(f.runtime.getModel("fixture", "fixture")!, normalizeContext({
				messages: [{ role: "user", content: "A different session still works", timestamp: Date.now() }],
			}), {
				sessionId: "another-session",
				onPayload: (payload) => { callerPayload = true; return payload; },
			}).result();
			expect(result.stopReason).toBe("stop");
			expect(callerPayload).toBe(true);
			if (legacy) expect(f.runtime.getRegisteredProviderConfig("fixture")!.streamSimple).toBe(f.legacyStream);
			else expect(f.runtime.getRegisteredNativeProvider("fixture")).toBe(f.provider);
			expect(f.requests.at(-1)!.body.input).not.toContainEqual(checkpoint);
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
	for (const hooksFirst of [false, true]) test.skipIf(!process.env.PI_COMPACTOR_FIXTURE_PATH)(`pi-compactor SDK flag prevents duplicate native work (companion first=${hooksFirst})`, async () => {
		const f = await fixture({
			hooks: await loadExternalExtension(process.env.PI_COMPACTOR_FIXTURE_PATH!), hooksFirst,
			flagValues: new Map([["compaction-model", "fixture/fixture"]]),
		});
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const requestsBefore = f.requests.length;
			const result = await f.session.compact();
			expect(result.summary).toBe("Portable summary fixture");
			expect(f.requests).toHaveLength(requestsBefore + 1);
			expect(f.requests.some((request) => new URL(request.url).pathname.endsWith("/compact"))).toBe(false);
			expect((result.details as any)?.type).not.toBe("pi-provider-compaction/openai-responses");
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});

	test("an explicitly released observer is reinstalled before the next request", async () => {
		const f = await fixture({ legacy: true });
		try {
			await f.session.prompt("A ".repeat(1000));
			const wrapper = f.runtime.getRegisteredProviderConfig("fixture")!.streamSimple!;
			Reflect.get(wrapper, STREAM_OBSERVER).release();
			expect(f.runtime.getRegisteredProviderConfig("fixture")!.streamSimple).toBe(f.legacyStream);
			await f.session.prompt("B ".repeat(100));
			expect(f.runtime.getRegisteredProviderConfig("fixture")!.streamSimple).not.toBe(f.legacyStream);
			const result = await f.session.compact();
			expect((result.details as any)?.version).toBe(3);
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});

	test("a replaced observer leaves ordinary compaction to Pi before any native spend", async () => {
		const f = await fixture({ legacy: true });
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const before = f.requests.length;
			f.runtime.registerProvider("fixture", { api: "openai-responses", streamSimple: f.legacyStream });
			const result = await f.session.compact();
			expect(result.summary).toContain("Portable summary fixture");
			expect(f.requests.slice(before)).toHaveLength(1);
			expect(f.requests.at(-1)!.url).not.toEndWith("/compact");
			expect(f.manager.getBranch()).toContainEqual(expect.objectContaining({
				customType: "pi-provider-compaction:diagnostic", data: { status: "portable: provider route changed since capture" },
			}));
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});

	for (const fastLast of [false, true]) test.skipIf(!process.env.PI_FAST_MODE_FIXTURE_PATH)(`pi-fast-mode composes with native compaction and survives reload (fast last=${fastLast})`, async () => {
		const fastFactory = await loadExternalExtension(process.env.PI_FAST_MODE_FIXTURE_PATH!);
		const agentDir = await mkdtemp(join(tmpdir(), "provider-compaction-fast-config-"));
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		let f: Awaited<ReturnType<typeof fixture>> | undefined;
		try {
			await mkdir(join(agentDir, "extensions"));
			await writeFile(join(agentDir, "extensions", "pi-fast-mode.json"), JSON.stringify({ active: true }));
			process.env.PI_CODING_AGENT_DIR = agentDir;
			const peak = process.env.PI_PEAK_HOURS_FIXTURE_PATH ? await loadExternalExtension(process.env.PI_PEAK_HOURS_FIXTURE_PATH) : undefined;
			const peakConfig = join(agentDir, "peak.json");
			await writeFile(peakConfig, JSON.stringify({ schedules: [{ providers: ["openai-codex"], outside: 0.5 }] }));
			f = await fixture({ api: "openai-codex-responses", fastFactory, fastLast, cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 }, ...(peak ? { hooks: (pi) => peak(pi, { configPath: peakConfig }) } : {}) });
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const result = await f.session.compact();
			expect((result.details as any).version).toBe(3);
			const expected = (20 * 1 + 4 * 2) / 1e6 * 2.5 * (peak ? 0.5 : 1);
			expect(result.usage?.cost.total).toBeCloseTo(expected * 2, 12);
			await f.session.prompt("C new");
			expect(f.requests.at(-1)!.body.input).toContainEqual(checkpoint);
			expect(f.requests.at(-1)!.body.service_tier).toBe("priority");
			await f.session.reload();
			await f.session.prompt("D after reload");
			expect(f.requests.at(-1)!.body.service_tier).toBe("priority");
			expect(f.requests.at(-1)!.body.input).not.toContainEqual(checkpoint);
			expect(f.errors).toEqual([]);
		} finally {
			try { await f?.close(); }
			finally {
				if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
				else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
				await rm(agentDir, { recursive: true, force: true });
			}
		}
	});
	test("a companion entry appended after compaction does not disable native replay", async () => {
		const f = await fixture({
			hooksFirst: true,
			hooks: (pi) => { pi.on("session_compact", () => { pi.appendEntry("companion-state", { captured: true }); }); },
		});
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const result = await f.session.compact();
			expect((result.details as any)?.version).toBe(3);
			await f.session.prompt("C after companion state");
			expect(f.requests.at(-1)!.body.input).toContainEqual(checkpoint);
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});

	test("an unrelated entry appended during compaction does not cancel it", async () => {
		let compacting = false;
		const f = await fixture({
			hooksFirst: true,
			hooks: (pi) => {
				pi.on("session_before_compact", () => { compacting = true; });
				pi.on("before_provider_request", () => {
					if (!compacting) return;
					compacting = false;
					pi.appendEntry("companion-state", { during: true });
				});
			},
		});
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const result = await f.session.compact();
			expect((result.details as any)?.version).toBe(3);
			await f.session.prompt("C after concurrent state");
			expect(f.requests.at(-1)!.body.input).toContainEqual(checkpoint);
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});

	test("a payload-level model rewrite prevents native replay", async () => {
		let rewrite = false;
		const f = await fixture({
			hooks: (pi) => {
				pi.on("before_provider_request", (event) => rewrite ? { ...(event.payload as object), model: "other-model" } : undefined);
			},
		});
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const result = await f.session.compact();
			expect((result.details as any)?.version).toBe(3);
			rewrite = true;
			await f.session.prompt("C with rewritten model");
			expect(f.requests.at(-1)!.body.model).toBe("other-model");
			expect(f.requests.at(-1)!.body.input).not.toContainEqual(checkpoint);
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});

	for (const api of ["openai-responses", "azure-openai-responses", "openai-codex-responses"]) test(`${api}: prefix-only acquisition and summary-only replay preserve retained and new messages`, async () => {
		const f = await fixture({ api });
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const result = await f.session.compact();
			expect(f.errors).toEqual([]);
			const native = f.requests.find((request) => new URL(request.url).pathname.endsWith("/compact") || request.body.input?.some((item: any) => item.type === "compaction_trigger"));
			expect(native).toBeDefined();
			if (api === "openai-codex-responses") {
				expect(native!.body.instructions).toBeUndefined();
				expect(native!.body.input[0]).toEqual(f.requests[0]!.body.input[0]);
				expect(native!.body.input[0].content).toContain("Fixture policy");
			}
			expect(JSON.stringify(native!.body.input)).toContain("A A A");
			expect(JSON.stringify(native!.body.input)).not.toContain("B B B");
			expect((result.details as any).version).toBe(3);
			await f.session.prompt("C new");
			const last = f.requests.at(-1)!.body;
			expect(last.input).toContainEqual(checkpoint);
			if (api === "openai-codex-responses") expect(last.input[0]).toEqual(f.requests[0]!.body.input[0]);
			expect(JSON.stringify(last.input)).toContain("B B B");
			expect(JSON.stringify(last.input)).toContain("C new");
			expect(last.input.filter((item: any) => JSON.stringify(item).includes("B B B"))).toHaveLength(1);
			expect(JSON.stringify(last.input)).not.toContain("<summary>");
		} finally { await f.close(); }
	});
	test("thinking-level changes retain native replay and the next reply's effort", async () => {
		const f = await fixture({ thinking: true });
		try {
			await f.session.prompt("A ".repeat(1000));
			f.session.setThinkingLevel("high");
			await f.session.prompt("B ".repeat(100));
			const result = await f.session.compact();
			expect((result.details as any)?.version).toBe(3);
			const native = f.requests.find((request) => new URL(request.url).pathname.endsWith("/compact"))!;
			expect(native.body.input).toContainEqual({ type: "configuration_update", reasoning: { effort: "low" } });
			expect(JSON.stringify(native.body.input)).not.toContain("B B B");
			f.session.setThinkingLevel("medium");
			await f.session.prompt("C new");
			const last = f.requests.at(-1)!.body;
			expect(last.input).toContainEqual(checkpoint);
			expect(last.input.at(-1)).toEqual({ type: "configuration_update", reasoning: { effort: "medium" } });
			expect(JSON.stringify(last.input)).toContain("B B B");
			expect(JSON.stringify(last.input)).toContain("C new");
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
	test("Codex compacts across an effort change without treating history as a request-only update", async () => {
		const f = await fixture({ api: "openai-codex-responses", thinking: true });
		try {
			await f.session.prompt("A ".repeat(1000));
			f.session.setThinkingLevel("high");
			await f.session.prompt("B ".repeat(1000));
			await f.session.prompt("C ".repeat(100));
			const foreground = f.requests.at(-1)!.body;
			const highUpdate = { type: "configuration_update", reasoning: { effort: "high" } };
			expect(foreground.reasoning.effort).toBe("low");
			expect(foreground.input.filter((item: any) => item.type === "configuration_update")).toEqual([highUpdate]);
			expect(foreground.input.at(-1).role).toBe("user");

			const result = await f.session.compact();
			expect((result.details as any)?.version).toBe(3);
			const native = f.requests.find(({ body }) => body.input?.some((item: any) => item.type === "compaction_trigger"))!;
			expect(native.body.reasoning.effort).toBe("low");
			expect(native.body.input).toContainEqual(highUpdate);
			expect(JSON.stringify(native.body.input)).not.toContain("C C C");

			f.session.setThinkingLevel("medium");
			await f.session.prompt("D new");
			const replay = f.requests.at(-1)!.body;
			expect(replay.input).toContainEqual(checkpoint);
			expect(replay.reasoning.effort).toBe("high");
			expect(replay.input.at(-1)).toEqual({ type: "configuration_update", reasoning: { effort: "medium" } });
			expect(JSON.stringify(replay.input)).toContain("C C C");
			expect(JSON.stringify(replay.input)).toContain("D new");
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
	test.each(["openai-responses", "azure-openai-responses"])("%s repeated compaction reuses the native prefix with readable history", async (api) => {
		const f = await fixture({ api, cached: true });
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const first = await f.session.compact();
			await f.session.prompt("C ".repeat(100));
			const prefix = f.requests.at(-1)!.body.input;
			const before = f.requests.length;
			const second = await f.session.compact();
			expect(second.details).toMatchObject({ providerCompaction: { path: "cached + native" } });
			const summaryInput = f.requests[before]!.body.input;
			expect(summaryInput.slice(0, prefix.length)).toEqual(prefix);
			expect(JSON.stringify(summaryInput[prefix.length])).toContain("<summary>");
			// Pi can report the older entry in session_compact when summary text repeats.
			expect(second.summary).toBe(first.summary);
			const native = f.requests.filter((request) => new URL(request.url).pathname.endsWith("/compact"));
			expect(native).toHaveLength(2);
			expect(native[1]!.body.input).toContainEqual(checkpoint);
			expect(JSON.stringify(native[1]!.body.input)).toContain("B B B");
			expect(JSON.stringify(native[1]!.body.input)).not.toContain("C C C");
			await f.session.prompt("D new");
			const lastInput = f.requests.at(-1)!.body.input;
			expect(lastInput).toContainEqual(checkpoint);
			const last = JSON.stringify(lastInput);
			expect(last).toContain("C C C");
			expect(last).not.toContain("B B B");
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
	test("actual context-hook redactions and insertions in the retained suffix survive native replay", async () => {
		let transform = false;
		const f = await fixture({ hooks(pi) {
			pi.on("context", (event) => {
				if (!transform) return;
				return { messages: [...event.messages.map((message) => message.role === "user" && JSON.stringify(message.content).includes("B B B") ? { ...message, content: "REDACTED B" } : message), { role: "user", content: "REQUEST ONLY", timestamp: 1 }] };
			});
			pi.on("before_provider_request", async (event) => { await Promise.resolve(); return { ...(event.payload as any), service_tier: "priority", fixture_unknown: { preserved: true } }; });
		} });
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			await f.session.compact();
			transform = true;
			await f.session.prompt("C new");
			const last = f.requests.at(-1)!.body;
			expect(last.input).toContainEqual(checkpoint);
			expect(JSON.stringify(last.input)).toContain("REDACTED B");
			expect(JSON.stringify(last.input)).not.toContain("B B B");
			expect(JSON.stringify(last.input)).toContain("REQUEST ONLY");
			expect(last.fixture_unknown).toEqual({ preserved: true });
			expect(last.service_tier).toBe("priority");
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
	test.each([false, true])("covered-prefix redaction reports all failed paths (cached=%s)", async (cached) => {
		const f = await fixture({ cached, hooks(pi) {
			pi.on("context", (event) => ({ messages: event.messages.map((message) => message.role === "user" && JSON.stringify(message.content).includes("A A A") ? { ...message, content: "REDACTED A" } : message) }));
		} });
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const result = await f.session.compact();
			expect(f.requests.some((request) => new URL(request.url).pathname.endsWith("/compact"))).toBe(false);
			expect((result.details as any).type).toBeUndefined();
			expect(f.manager.getBranch().reverse().find((entry) => entry.type === "custom" && entry.customType === "pi-provider-compaction:diagnostic")).toMatchObject({ data: { status: "portable: projected prefix differs from request context" + (cached ? "; summary coverage or retained boundary cannot be proved" : "") } });
		} finally { await f.close(); }
	});
	test.each([false, true])("serializer drift reports a fixed content-free native rejection (cached=%s)", async (cached) => {
		const secret = "WIRE_ONLY_PRIVATE_POLICY";
		const f = await fixture({ cached, hooks(pi) {
			pi.on("before_provider_request", (event) => {
				const payload = event.payload as any;
				return { ...payload, input: payload.input.map((item: any, index: number) => index === 0 ? { ...item, content: [{ type: "input_text", text: secret }] } : item) };
			});
		} });
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const before = f.requests.length;
			const result = await f.session.compact();
			expect(f.requests.slice(before).some((request) => request.url.endsWith("/compact"))).toBe(false);
			if (cached) expect((result.details as any).providerCompaction.path).toBe("standard");
			const diagnostics = f.manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "pi-provider-compaction:diagnostic");
			expect(diagnostics.at(-1)).toMatchObject({ data: { status: "portable: prepared input differs from serializer" } });
			expect(JSON.stringify(diagnostics)).not.toContain(secret);
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
	test("a later valid request does not inherit a serializer rejection", async () => {
		let rewrite = true;
		const f = await fixture({ hooks(pi) {
			pi.on("before_provider_request", (event) => {
				if (!rewrite) return;
				const payload = event.payload as any;
				return { ...payload, input: [...payload.input, { role: "user", content: "request-only rewrite" }] };
			});
		} });
		try {
			await f.session.prompt("A ".repeat(1000));
			rewrite = false;
			await f.session.prompt("B ".repeat(100));
			const result = await f.session.compact();
			expect((result.details as any).providerCompaction.path).toBe("standard + native");
			expect(f.manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === "pi-provider-compaction:diagnostic")).toBe(false);
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
	for (const change of ["payload", "policy", "history", "invalidate"] as const) test(`${change} change returns the untouched portable request`, async () => {
		let transform = false;
		let api: ExtensionAPI;
		const f = await fixture({ hooks(pi) {
			api = pi;
			pi.on("before_provider_request", (event) => {
				if (!transform) return;
				const payload = event.payload as any;
				if (change === "payload") return { ...payload, input: [...payload.input, { role: "user", content: "PAYLOAD ONLY" }] };
				if (change === "policy") return { ...payload, instructions: "new privacy policy" };
			});
		} });
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			await f.session.compact();
			transform = true;
			if (change === "invalidate") api!.events.emit("pi-provider-compaction:invalidate", {});
			if (change === "history") {
				const entry = f.manager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "user")!;
				f.manager.appendContextEdit(entry.id, null);
			}
			await f.session.prompt("C new");
			const last = f.requests.at(-1)!.body;
			expect(last.input.some((item: any) => item.type === "compaction")).toBe(false);
			expect(JSON.stringify(last.input)).toContain("<summary>");
			if (change === "payload") expect(JSON.stringify(last.input)).toContain("PAYLOAD ONLY");
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
	test("auth rotation inside a payload hook cannot associate B credentials with A's capture", async () => {
		let rotate: (() => void) | undefined;
		const f = await fixture({ hooks(pi) { pi.on("before_provider_request", () => { rotate?.(); }); } });
		try {
			await f.session.prompt("A ".repeat(1000));
			rotate = () => { f.authControl.key = "new-account"; };
			await f.session.prompt("B ".repeat(100));
			await f.session.compact();
			expect(f.requests.some((request) => new URL(request.url).pathname.endsWith("/compact"))).toBe(false);
		} finally { await f.close(); }
	});
	for (const phase of ["fresh-auth", "native-abort", "late-hook-edit"] as const) test(`${phase}: stale asynchronous work never commits native state`, async () => {
		let editLate = false;
		let mutate: (() => void) | undefined;
		const f = await fixture({ hooks(pi) { pi.on("session_before_compact", () => { if (editLate) mutate?.(); }); } });
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const target = f.manager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "user")!;
			mutate = () => { f.manager.appendContextEdit(target.id, null); };
			const before = f.requests.length;
			if (phase === "fresh-auth") f.authControl.beforeResolve = () => {
				if (f.requests.length === before + 1) { f.authControl.beforeResolve = undefined; mutate!(); }
			};
			if (phase === "native-abort") f.authControl.beforeNative = () => { f.session.abortCompaction(); };
			editLate = phase === "late-hook-edit";
			if (editLate) {
				await f.session.compact();
				await f.session.prompt("C new");
				expect(f.requests.at(-1)!.body.input.some((item: any) => item.type === "compaction")).toBe(false);
			} else {
				await expect(f.session.compact()).rejects.toThrow();
				expect(f.manager.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
			}
		} finally { await f.close(); }
	});
	for (const lifecycle of ["reload", "resume", "fork", "tree"] as const) test(`${lifecycle} invalidates runtime-local native eligibility`, async () => {
		const f = await fixture();
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			await f.session.compact();
			if (lifecycle === "tree") await f.session.extensionRunner.emit({ type: "session_tree", newLeafId: f.manager.getLeafId(), oldLeafId: null, fromExtension: false } as any);
			else {
				await f.session.extensionRunner.emit({ type: "session_shutdown", reason: lifecycle });
				await f.session.extensionRunner.emit({ type: "session_start", reason: lifecycle });
			}
			await f.session.prompt("C new");
			expect(f.requests.at(-1)!.body.input.some((item: any) => item.type === "compaction")).toBe(false);
			expect(JSON.stringify(f.requests.at(-1)!.body.input)).toContain("<summary>");
		} finally { await f.close(); }
	});
	test("companion-extension custom entries neither block native compaction nor leak into requests", async () => {
		const f = await fixture();
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			// pi-tps/herdr style state entries appear after capture and are message-less.
			f.manager.appendCustomEntry("companion:metric", { tokens: 42 });
			const result = await f.session.compact();
			expect((result.details as any).version).toBe(3);
			await f.session.prompt("C new");
			const last = f.requests.at(-1)!.body.input;
			expect(last).toContainEqual(checkpoint);
			expect(JSON.stringify(last)).toContain("C new");
			expect(JSON.stringify(last)).not.toContain("companion:metric");
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
	test("custom-message triggerTurn runs capture and replay native state like user runs", async () => {
		const f = await fixture();
		try {
			await f.session.prompt("A ".repeat(1000));
			// Pi 1.2.0 fires before_agent_start for sendMessage({ triggerTurn: true }) runs.
			await f.session.sendCustomMessage({ customType: "test", content: [{ type: "text", text: "CUSTOM RUN" }], display: false }, { triggerTurn: true });
			await f.session.waitForIdle();
			await f.session.prompt("B ".repeat(100));
			const result = await f.session.compact();
			expect(f.errors).toEqual([]);
			expect((result.details as any).version).toBe(3);
			const native = f.requests.find((request) => new URL(request.url).pathname.endsWith("/compact"))!;
			const covered = JSON.stringify(native.body.input);
			expect(covered).toContain("CUSTOM RUN");
			expect(covered).toContain("A A A");
			expect(covered).not.toContain("B B B");
			await f.session.prompt("C new");
			const last = f.requests.at(-1)!.body.input;
			expect(last).toContainEqual(checkpoint);
			const replayed = JSON.stringify(last);
			expect(replayed).toContain("B B B");
			expect(replayed).toContain("C new");
			expect(replayed).not.toContain("CUSTOM RUN");
			expect(replayed).not.toContain("<summary>");
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
	test.each(["rejected", "auth changed", "final lookup throws", "invalid compact output", "invalid remote checkpoint"])("native fallback preserves portable work and billed usage: %s", async mode => {
		const f = await fixture({
			nativeFailure: mode === "rejected", invalidNative: mode.startsWith("invalid"),
			api: mode === "invalid remote checkpoint" ? "openai-codex-responses" : undefined,
			firstHooks(pi) {
				if (mode !== "final lookup throws") return;
				pi.on("session_before_compact", (_event, ctx) => {
					const registry = ctx.modelRegistry;
					const original = registry.getApiKeyAndHeaders.bind(registry);
					f.authControl.beforeNative = () => {
						registry.getApiKeyAndHeaders = async () => {
							registry.getApiKeyAndHeaders = original;
							throw new Error("fixture failure");
						};
					};
				});
			},
		});
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const before = f.requests.length;
			if (mode === "auth changed") f.authControl.beforeNative = () => { f.authControl.key = "new-account"; };
			const result = await f.session.compact();
			expect(result.summary).toContain("Portable summary fixture");
			expect(f.requests.length - before).toBe(2);
			expect((result.details as any).type).toBeUndefined();
			expect(result.usage?.input).toBe(mode === "rejected" ? 20 : 40);
			expect(result.usage?.output).toBe(mode === "rejected" ? 4 : 8);
			const reason = mode === "auth changed" ? "auth changed after native generation" : "native acquisition or validation failed";
			expect(f.manager.getBranch().reverse().find((entry) => entry.type === "custom" && entry.customType === "pi-provider-compaction:diagnostic")).toMatchObject({ data: { status: `portable: ${reason}` } });
			expect(JSON.stringify(f.manager.getBranch())).not.toContain("fixture failure");
			await f.session.prompt("C after portable fallback");
			expect(JSON.stringify(f.requests.at(-1)!.body)).not.toContain("pi-provider-compaction:diagnostic");
		} finally { await f.close(); }
	});
});

describe("request-wide time-of-day pricing", () => {
	test.skipIf(!process.env.PI_PEAK_HOURS_FIXTURE_PATH)("mixed-API auxiliary calls survive lazy provider recomposition", async () => {
		const peak = await loadExternalExtension(process.env.PI_PEAK_HOURS_FIXTURE_PATH!);
		const configDir = await mkdtemp(join(tmpdir(), "provider-peak-mixed-"));
		const configPath = join(configDir, "peak.json");
		await writeFile(configPath, JSON.stringify({ schedules: [{ providers: ["fixture"], outside: 0.5 }] }));
		const f = await fixture({ api: "openai-completions", mixedApis: true, cached: true, cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 }, hooks: (pi) => peak(pi, { configPath }) });
		try {
			await f.session.prompt("A ".repeat(100));
			const model = f.runtime.getModel("fixture", "aux-responses")!;
			for (let index = 0; index < 3; index++) {
				const reply = await f.runtime.streamSimple(model, normalizeContext({ messages: [{ role: "user", content: "Auxiliary work", timestamp: Date.now() }] }), {
					sessionId: "independent-summary-routing",
					transformHeaders: (headers) => f.session.extensionRunner.emitBeforeProviderHeaders(headers),
				}).result();
				expect(reply.stopReason).toBe("stop");
				expect(reply.usage.cost.total).toBeCloseTo((5 + 15 * 0.5 + 4 * 2) / 1e6 * 0.5, 12);
			}
			expect(f.errors).toEqual([]);
		} finally { await f.close(); await rm(configDir, { recursive: true, force: true }); }
	});
	for (const api of ["openai-completions", "openai-responses"] as const) for (const hooksFirst of [false, true]) {
		test.skipIf(!process.env.PI_PEAK_HOURS_FIXTURE_PATH)(`prices foreground, warming, compaction and branch usage once (${api}, peak first=${hooksFirst})`, async () => {
			const peak = await loadExternalExtension(process.env.PI_PEAK_HOURS_FIXTURE_PATH!);
			const configDir = await mkdtemp(join(tmpdir(), "provider-peak-"));
			const configPath = join(configDir, "peak.json");
			await writeFile(configPath, JSON.stringify({ schedules: [{ providers: ["fixture"], outside: 0.5 }] }));
			let sent: any;
			const f = await fixture({
				api, cached: true, hooksFirst, cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 },
				hooks(pi) {
					peak(pi, { configPath });
					pi.on("context_with_system", (event) => { sent = normalizeContext({ messages: convertToLlm(event.messages) }); });
				},
			});
			try {
				await f.session.prompt("A ".repeat(1000));
				await f.session.prompt("B ".repeat(100));
				// The fixture bills 20 total input (15 cached) and 4 output tokens.
				const expected = (5 * 1 + 15 * 0.5 + 4 * 2) / 1e6 * 0.5;
				const assistant: any = f.session.messages.filter((message) => message.role === "assistant").at(-1);
				expect(assistant.usage.cost.total).toBeCloseTo(expected, 12);
				const warmed = await f.runtime.streamSimple(f.session.model!, sent, { sessionId: f.manager.getSessionId(), maxTokens: 1, onPayload: () => undefined }).result();
				expect(warmed.usage.cost.total).toBeCloseTo(expected, 12);
				const result = await f.session.compact();
				expect(result.usage?.cacheRead).toBe(15);
				if (api === "openai-responses") {
					expect((result.details as any).version).toBe(3);
					expect((result.details as any).portableUsage.cost.total).toBeCloseTo(expected, 12);
					expect((result.details as any).nativeUsage.cost.total).toBeCloseTo((20 * 1 + 4 * 2) / 1e6 * 0.5, 12);
				} else expect(result.usage?.cost.total).toBeCloseTo(expected, 12);
				await f.session.prompt("C after compaction");
				const root = f.manager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "user")!;
				const tree = await f.session.navigateTree(root.id, { summarize: true });
				expect(tree.cancelled).toBe(false);
				const summary = f.manager.getBranch().find((entry) => entry.type === "branch_summary");
				expect(summary?.type).toBe("branch_summary");
				if (summary?.type === "branch_summary") expect(summary.usage?.cost.total).toBeCloseTo(expected, 12);
				expect(f.errors).toEqual([]);
				await f.session.reload();
				await f.session.prompt("D after reload");
				const reloaded: any = f.session.messages.filter((message) => message.role === "assistant").at(-1);
				expect(reloaded.usage.cost.total).toBeCloseTo(expected, 12);
				expect(f.errors).toEqual([]);
			} finally { await f.close(); await rm(configDir, { recursive: true, force: true }); }
		});
	}
});

describe("cached portable summaries", () => {
	test.each(["openai-codex-responses", "openai-responses", "azure-openai-responses"])("%s defaults to one portable request even across repeated compaction", async (api) => {
		const f = await fixture({ api, cached: true, settings: { providerCompaction: undefined } });
		try {
			await f.session.prompt("A ".repeat(1000));
			for (const turn of ["B", "C"]) {
				await f.session.prompt((turn + " ").repeat(100));
				const before = f.requests.length;
				const result = await f.session.compact();
				expect(f.requests).toHaveLength(before + 1);
				expect(result.details).toMatchObject({ providerCompaction: { path: "cached" } });
				expect(Object.keys((result.details as any).providerCompaction.elapsedMsByPath)).toEqual(["cached"]);
				expect(result.summary).toContain("Portable summary fixture");
			}
			expect(JSON.stringify(f.requests.map(r => r.body))).not.toContain("compaction_trigger");
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});

	test("cold Codex without native opt-in leaves standard compaction to Pi", async () => {
		const f = await fixture({ api: "openai-codex-responses", settings: { providerCompaction: {} } });
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const before = f.requests.length;
			const result = await f.session.compact();
			expect(result.summary).toContain("Portable summary fixture");
			expect(f.requests).toHaveLength(before + 1);
			expect(result.details).not.toHaveProperty("nativeUsage");
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});

	test.each(["short", "none"])("Responses Compact inherits foreground session routing (%s)", async (cacheRetention) => {
		const f = await fixture({ cached: true, settings: { providerCompaction: { nativeCheckpoints: true, cacheRetention } } });
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const foreground = f.requests.at(-1)!;
			await f.session.compact();
			const native = f.requests.at(-1)!;
			expect(native.url.endsWith("/compact")).toBe(true);
			expect(foreground.headers.get("x-client-request-id")).toBe(cacheRetention === "none" ? null : f.manager.getSessionId());
			expect(native.headers.get("x-client-request-id")).toBe(foreground.headers.get("x-client-request-id"));
			expect(native.body.prompt_cache_key).toBe(foreground.body.prompt_cache_key);
		} finally { await f.close(); }
	});

	test.each(["short", "none"])("Codex preserves foreground routing across native and repeated compaction (%s)", async (cacheRetention) => {
		const f = await fixture({ api: "openai-codex-responses", cached: true, thinking: true, settings: { providerCompaction: { nativeCheckpoints: true, cacheRetention } } });
		try {
			await f.session.prompt("A ".repeat(1000));
			for (const turn of ["B", "C"]) {
				await f.session.prompt((turn + " ").repeat(100));
				const foreground = f.requests.at(-1)!;
				const before = f.requests.length;
				const result = await f.session.compact();
				const [summary, native] = f.requests.slice(before);
				expect(f.requests).toHaveLength(before + 2);
				expect(native!.body.input.at(-1)).toEqual({ type: "compaction_trigger" });
				expect(native!.body.input.slice(0, -1)).toEqual(foreground.body.input.slice(0, native!.body.input.length - 1));
				const sessionId = cacheRetention === "none" ? null : f.manager.getSessionId();
				for (const request of [foreground, native!]) {
					expect(request.headers.get("session-id")).toBe(sessionId);
					expect(request.headers.get("x-client-request-id")).toBe(sessionId);
					expect(request.body.prompt_cache_key ?? null).toBe(sessionId);
				}
				if (!sessionId) {
					expect(result.details).toMatchObject({ providerCompaction: { path: "standard + native" } });
					continue;
				}
				expect(result.details).toMatchObject({ providerCompaction: { path: "cached + native" } });
				expect(Object.keys((result.details as any).providerCompaction.elapsedMsByPath)).toEqual(["cached", "native"]);
				expect(summary!.headers.get("session-id")).toBe(sessionId);
				expect(summary!.headers.get("x-client-request-id")).toBe(sessionId);
				expect(summary!.body.prompt_cache_key).toBe(sessionId);
				expect(summary!.body.tools).toEqual(foreground.body.tools);
				expect(summary!.body.instructions).toEqual(foreground.body.instructions);
				const prefix = foreground.body.input;
				expect(summary!.body.input.slice(0, prefix.length)).toEqual(prefix);
				if (turn === "C") {
					expect(prefix).toContainEqual(checkpoint);
					expect(JSON.stringify(prefix)).not.toContain("<summary>");
					const readable = JSON.stringify(summary!.body.input[prefix.length]);
					expect(readable).toContain("<summary>");
					expect(readable).toContain("Portable summary fixture");
					expect(JSON.stringify(native!.body.input)).not.toContain("<summary>");
				}
			}
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});

	test.each([0, 100, 16384])("summary output is independent of reserveTokens=%s", async (reserveTokens) => {
		const f = await fixture({ cached: true, minimumSummaryTokens: 128, settings: { compaction: { enabled: false, keepRecentTokens: 40, reserveTokens } } });
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const before = f.requests.length;
			const result = await f.session.compact();
			expect((result.details as any).providerCompaction.path).toBe("cached + native");
			expect(f.requests).toHaveLength(before + 2);
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});

	test.each([false, true])("reuses final prompt prefix and keeps native acquisition single (thinking=%s)", async (thinking) => {
		const f = await fixture({ cached: true, cacheTtl: 300, thinking });
		try {
			await f.session.prompt("User constraint: do not deploy. " + "A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const prefix = f.requests.at(-1)!.body;
			const before = f.requests.length;
			const result = await f.session.compact();
			const summary = f.requests.slice(before).find((request) => !request.url.endsWith("/compact"))!;
			expect(summary.body.input.slice(0, prefix.input.length)).toEqual(prefix.input);
			expect(summary.body.tools).toEqual(prefix.tools);
			expect(summary.body.input.some((item: any) => JSON.stringify(item).includes("retained-boundary"))).toBe(true);
			expect((result.details as any).providerCompaction.path).toBe("cached + native");
			expect(f.requests).toHaveLength(before + 2);
			expect(result.usage?.cacheRead).toBe(15);
			await f.session.prompt("Continue unfinished work");
			expect(f.requests.at(-1)!.body.input).toContainEqual(checkpoint);
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
	test.each([
		{ api: "openai-completions", builtin: "deepseek" },
		{ api: "openai-completions", builtin: "xiaomi" },
		{ api: "anthropic-messages" },
	])("portable-only cached compaction uses the real $api adapter ($builtin)", async (options) => {
		const f = await fixture({ ...options, cached: true });
		try {
			await f.session.prompt("User constraint: do not deploy. " + "A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const previous = f.requests.at(-1)!.body;
			const before = f.requests.length;
			const result = await f.session.compact();
			const summary = f.requests.at(-1)!.body;
			expect((result.details as any).providerCompaction.path).toBe("cached");
			expect(f.manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "pi-provider-compaction:diagnostic")).toHaveLength(0);
			expect(f.requests).toHaveLength(before + 1);
			expect(summary.messages[0]).toEqual(previous.messages[0]);
			expect(JSON.stringify(summary)).toContain("retained-boundary");
			expect(result.usage?.cacheRead).toBe(15);
			await f.session.prompt("Continue unfinished work");
			expect(f.errors).toEqual([]);
			if (options.builtin) expect(f.runtime.getRegisteredNativeProvider(options.builtin)).toBeUndefined();
		} finally { await f.close(); }
	});
	test.each(["google-generative-ai", "google-vertex"])("%s reuses the final request prefix for a portable summary", async (api) => {
		const f = await fixture({ api, cached: true });
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const previous = f.requests.at(-1)!;
			const before = f.requests.length;
			const result = await f.session.compact();
			expect(f.requests).toHaveLength(before + 1);
			const summary = f.requests.at(-1)!;
			expect(summary.url).toBe(previous.url);
			expect(summary.url).toContain(":streamGenerateContent");
			expect(summary.body.contents.slice(0, -1)).toEqual(previous.body.contents);
			expect(summary.body.systemInstruction).toEqual(previous.body.systemInstruction);
			expect(JSON.stringify(summary.body.contents.at(-1))).toContain("Write a portable context checkpoint");
			expect((result.details as any).providerCompaction.path).toBe("cached");
			expect(result.usage?.cacheRead).toBe(15);
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
	test("switching APIs retires native state and can acquire a fresh cached summary", async () => {
		const f = await fixture({ cached: true });
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			expect((await f.session.compact()).details).toMatchObject({ version: 3 });
			const original = f.session.model!;
			const google: Model<"google-generative-ai"> = { ...original, api: "google-generative-ai", provider: "google-fixture", id: "gemini-fixture", compat: undefined };
			f.runtime.registerNativeProvider(createProvider({ id: google.provider, name: "Gemini fixture", baseUrl: google.baseUrl, models: [google], api: googleGenerativeAIApi(), auth: f.provider.auth }));
			await f.session.setModel(google);
			await f.session.prompt("C ".repeat(100));
			const googleBody = f.requests.at(-1)!.body;
			expect(JSON.stringify(googleBody.contents)).toContain("<summary>");
			expect(JSON.stringify(googleBody)).not.toContain("native-prefix");
			const result = await f.session.compact();
			expect(result.details).toMatchObject({ providerCompaction: { path: "cached" } });
			await f.session.setModel(original);
			await f.session.prompt("D new");
			expect(JSON.stringify(f.requests.at(-1)!.body.input)).not.toContain("native-prefix");
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
	test("a retained assistant outside the capture is not pulled into the summary", async () => {
		const f = await fixture({ cached: true, builtin: "deepseek", api: "openai-completions", settings: { compaction: { enabled: false, reserveTokens: 1000, keepRecentTokens: 1 } } });
		try {
			await f.session.prompt("Preserve this task history. " + "A ".repeat(1000));
			const result = await f.session.compact();
			expect((result.details as any).providerCompaction.path).toBe("cached");
			expect(JSON.stringify(f.requests.at(-1)!.body)).toContain("first retained message is outside this request");
			const kept = f.manager.getBranch().find((entry) => entry.id === result.firstKeptEntryId);
			expect(kept?.type === "message" && kept.message.role).toBe("assistant");
		} finally { await f.close(); }
	});
	test("cached summaries see late tool output that ordinary serialization clips", async () => {
		const marker = "LATE_CALIBRATION_Z92Q";
		const f = await fixture({ cached: true, builtin: "deepseek", api: "openai-completions", seed(manager, model) {
			manager.appendMessage({ role: "user", content: "Read fixture.txt; preserve its final calibration value. Do not deploy.", timestamp: 1 });
			manager.appendMessage({ role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [{ type: "toolCall", id: "read-fixture", name: "read", arguments: { path: "fixture.txt" } }], stopReason: "toolUse", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 2 });
			manager.appendMessage({ role: "toolResult", toolCallId: "read-fixture", toolName: "read", content: [{ type: "text", text: "padding ".repeat(1000) + marker }], isError: false, timestamp: 3 });
			manager.appendMessage({ role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [{ type: "text", text: "File loaded." }], stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 4 });
		} });
		try {
			await f.session.prompt("Retain this new work verbatim: " + "B ".repeat(100));
			const result = await f.session.compact();
			expect((result.details as any).providerCompaction.path).toBe("cached");
			expect(JSON.stringify(f.requests.at(-1)!.body)).toContain(marker);
			expect((result.details as any).readFiles).toEqual(["fixture.txt"]);
		} finally { await f.close(); }
	});
	test("file lists alone cannot become a cached or standard checkpoint", async () => {
		const f = await fixture({ cached: true, hooksFirst: true, hooks(pi) {
			pi.on("session_before_compact", event => { event.preparation.fileOps.read.add("a.ts"); });
		}, beforeReply(body) {
			if (/retained-boundary|<conversation>/.test(JSON.stringify(body))) {
				return completion("<read-files>\na.ts\n</read-files>", true);
			}
		} });
		try {
			await f.session.prompt("A ".repeat(1000)); await f.session.prompt("B ".repeat(100));
			const before = f.requests.length;
			await expect(f.session.compact()).rejects.toThrow("Compaction cancelled");
			expect(f.requests).toHaveLength(before + 2);
			expect(f.manager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
		} finally { await f.close(); }
	});
	test.each([false, true])("incomplete cached output has one accounted fallback, or cancels (cachedOnly=%s)", async (cachedOnly) => {
		let context: any, bus: any;
		const f = await fixture({ cached: true, summaryLength: true, cacheTtl: 300, hooks(pi) { bus = pi.events; pi.on("agent_settled", (_event, ctx) => { context = ctx; }); } });
		try {
			await f.session.prompt("A ".repeat(1000)); await f.session.prompt("B ".repeat(100));
			const before = f.requests.length;
			if (cachedOnly) {
				let state: any, promise: Promise<boolean> | undefined;
				bus.emit("pi-provider-compaction:cache-state", { context, respond: (value: any) => { state = value; } });
				bus.emit("pi-provider-compaction:compact-cached", { context, cycle: state.cycle, isCurrent: () => true, run: async () => { await f.session.compact(); return true; }, respond: (value: Promise<boolean>) => { promise = value; } });
				await expect(promise).rejects.toThrow();
				expect(f.requests).toHaveLength(before + 1);
				expect(f.manager.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
			} else {
				const result = await f.session.compact();
				expect(f.requests).toHaveLength(before + 3);
				expect((result.details as any).providerCompaction.path).toBe("standard + native");
				expect(result.usage?.cacheRead).toBe(30);
			}
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
	test.each([false, true])("failed standard fallback preserves each reported bill once (truncated=%s)", async (truncated) => {
		const f = await fixture({ cached: true, summaryLength: true, beforeReply(body) {
			if (JSON.stringify(body).includes("<conversation>")) return truncated ? completion("Partial", true, true) : Response.json({ error: { message: "fixture failure" } }, { status: 400 });
		} });
		try {
			await f.session.prompt("A ".repeat(1000)); await f.session.prompt("B ".repeat(100));
			const before = f.requests.length;
			await expect(f.session.compact()).rejects.toThrow("Compaction cancelled");
			expect(f.requests).toHaveLength(before + 2);
			expect(f.manager.getBranch().at(-1)).toMatchObject({ type: "custom", customType: "pi-provider-compaction:diagnostic", data: {
				status: "cancelled: portable summary generation failed", usage: { cacheRead: truncated ? 30 : 15 },
				usageByPath: { cached: { cacheRead: 15 }, ...(truncated ? { standard: { cacheRead: 15 } } : {}) },
			} });
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
	test("invalidation aborts the in-flight cached transport without a retired diagnostic", async () => {
		let bus: ExtensionAPI["events"], aborted = false;
		const f = await fixture({ cached: true,
			hooks(pi) { bus = pi.events; },
			beforeReply(body, signal) {
				if (!JSON.stringify(body).includes("Write a portable context checkpoint")) return;
				bus.emit("pi-provider-compaction:invalidate", undefined);
				aborted = signal?.aborted === true;
			},
		});
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const before = f.requests.length;
			await expect(f.session.compact()).rejects.toThrow();
			expect(aborted).toBe(true);
			expect(f.requests).toHaveLength(before + 1);
			expect(f.manager.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
			expect(f.manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "pi-provider-compaction:diagnostic")).toHaveLength(0);
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
	test("a rejected one-token refresh leaves the foreground native capture intact", async () => {
		let sent: any;
		const f = await fixture({ hooks(pi) {
			pi.on("context_with_system", event => { sent = normalizeContext({ messages: convertToLlm(event.messages) }); });
		} });
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			await f.runtime.streamSimple(f.session.model!, sent, {
				sessionId: f.manager.getSessionId(), maxTokens: 1,
				onPayload: () => { f.authControl.key = "rotated"; },
			}).result();
			expect(f.authControl.key).toBe("rotated");
			f.authControl.key = "fixture";
			const result = await f.session.compact();
			expect((result.details as any).version).toBe(3);
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
	test("a successful one-token warmer refreshes cache evidence and keeps summary coverage", async () => {
		let context: any, sent: any, bus: any;
		const f = await fixture({ cached: true, cacheTtl: 300, builtin: "deepseek", api: "openai-completions", hooks(pi) {
			bus = pi.events;
			pi.on("context_with_system", (event) => { sent = normalizeContext({ messages: convertToLlm(event.messages) }); });
			pi.on("agent_settled", (_event, ctx) => { context = ctx; });
		} });
		const query = () => { let state: any; bus.emit("pi-provider-compaction:cache-state", { context, respond: (value: any) => { state = value; } }); return state; };
		try {
			await f.session.prompt("A ".repeat(1000)); await f.session.prompt("B ".repeat(100));
			const before = query();
			await new Promise((resolve) => setTimeout(resolve, 5));
			await f.runtime.streamSimple(f.session.model!, sent, { sessionId: f.manager.getSessionId(), maxTokens: 1, onPayload: () => undefined }).result();
			const after = query();
			expect(after.available).toBe(true);
			expect(after.cycle).not.toBe(before.cycle);
			expect(after.expiresAt).toBeGreaterThan(before.expiresAt);
			const result = await f.session.compact();
			expect((result.details as any).providerCompaction.path).toBe("cached");
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
	test("a late warmer cannot republish evidence consumed by compaction", async () => {
		let context: any, sent: any, bus: any;
		let entered!: () => void, release!: () => void;
		const started = new Promise<void>((resolve) => { entered = resolve; });
		const released = new Promise<void>((resolve) => { release = resolve; });
		const f = await fixture({ cached: true, cacheTtl: 300, builtin: "deepseek", api: "openai-completions", hooks(pi) {
			bus = pi.events;
			pi.on("context_with_system", (event) => { sent = normalizeContext({ messages: convertToLlm(event.messages) }); });
			pi.on("agent_settled", (_event, ctx) => { context = ctx; });
		}, async beforeReply(body) {
			if ((body.max_completion_tokens ?? body.max_tokens) === 1) { entered(); await released; }
		} });
		const query = () => { let state: any; bus.emit("pi-provider-compaction:cache-state", { context, respond: (value: any) => { state = value; } }); return state; };
		let warmer: Promise<unknown> | undefined;
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			warmer = f.runtime.streamSimple(f.session.model!, sent, { sessionId: f.manager.getSessionId(), maxTokens: 1, onPayload: () => undefined }).result();
			await started;
			await f.session.compact();
			expect(query().available).toBe(false);
			release();
			await warmer;
			expect(query().available).toBe(false);
			expect(f.errors).toEqual([]);
		} finally { release(); await warmer; await f.close(); }
	});
	test("unknown cache lifetime remains unknown but manual cached summarization is available", async () => {
		let query: (() => any) | undefined;
		const f = await fixture({ cached: true, hooks(pi) { pi.on("agent_settled", (_event, ctx) => {
			query = () => { let state: any; pi.events.emit("pi-provider-compaction:cache-state", { context: ctx, respond: (value: any) => { state = value; } }); return state; };
		}); } });
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			expect(query!()).toMatchObject({ available: true, expiresAt: undefined });
			const result = await f.session.compact();
			expect((result.details as any).providerCompaction.path).toBe("cached + native");
		} finally { await f.close(); }
	});
	for (const hooksFirst of [false, true]) test.skipIf(!process.env.PI_IDLE_COMPACTION_FIXTURE_PATH)(`idle compaction buys one cached summary (scheduler first=${hooksFirst})`, async () => {
		const f = await fixture({
			hooks: await loadExternalExtension(process.env.PI_IDLE_COMPACTION_FIXTURE_PATH!), hooksFirst,
			cacheTtl: 5.2, cost: { input: 20, output: 10, cacheRead: 0.1, cacheWrite: 0 },
			settings: { idleCompaction: { enabled: true }, compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 40 } },
			beforeReply() {
				return completion("Portable summary fixture", true, false, 60_000);
			},
		});
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			const deadline = Date.now() + 3000;
			while (!f.manager.getBranch().some(entry => entry.type === "compaction") && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
			expect(f.manager.getBranch().filter(entry => entry.type === "compaction")).toMatchObject([
				{ details: { providerCompaction: { path: "cached" } } },
			]);
			expect(f.requests).toHaveLength(3);
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});

	test("cached-only requires the current cycle and returns only portable output even without a TTL", async () => {
		let context: any, bus: any;
		const f = await fixture({ cached: true, hooks(pi) { bus = pi.events; pi.on("agent_settled", (_event, ctx) => { context = ctx; }); } });
		try {
			await f.session.prompt("A ".repeat(1000));
			await f.session.prompt("B ".repeat(100));
			let state: any; bus.emit("pi-provider-compaction:cache-state", { context, respond: (value: any) => { state = value; } });
			let promise: Promise<boolean> | undefined, invoked = false;
			bus.emit("pi-provider-compaction:compact-cached", { context, cycle: "stale", isCurrent: () => true, run: async () => { invoked = true; return true; }, respond: (value: Promise<boolean>) => { promise = value; } });
			expect(await promise).toBe(false); expect(invoked).toBe(false);
			const before = f.requests.length;
			bus.emit("pi-provider-compaction:compact-cached", { context, cycle: state.cycle, isCurrent: () => true, run: async () => { await f.session.compact(); return true; }, respond: (value: Promise<boolean>) => { promise = value; } });
			expect(await promise).toBe(true);
			expect(f.requests).toHaveLength(before + 1);
			expect(f.manager.getBranch().find((entry) => entry.type === "compaction")).toMatchObject({
				details: { providerCompaction: { path: "cached" } },
			});
			expect(f.errors).toEqual([]);
		} finally { await f.close(); }
	});
});

for (const phase of ["before", "during", "invalidated", "revoked", "in-flight revocation"] as const) test(`cached-only cancels without fallback: ${phase}`, async () => {
	let context: any, bus: any, authorized = true, aborted = false;
	const f = await fixture({
		cached: true,
		hooks(pi) { bus = pi.events; pi.on("agent_settled", (_event, ctx) => { context = ctx; }); },
		firstHooks(pi) { pi.on("session_before_compact", async () => {
			if (phase === "before") await f.session.followUp("New user work");
			if (phase === "invalidated") pi.events.emit("pi-provider-compaction:invalidate", {});
			if (phase === "revoked") authorized = false;
		}); },
		async beforeReply(body, signal) {
			if (!JSON.stringify(body).includes("Write a portable context checkpoint")) return;
			if (phase === "during") await f.session.followUp("New user work");
			if (phase === "in-flight revocation") {
				authorized = false;
				await new Promise<void>(resolve => {
					const timeout = setTimeout(resolve, 1500);
					signal?.addEventListener("abort", () => { clearTimeout(timeout); aborted = true; resolve(); }, { once: true });
				});
			}
		},
	});
	try {
		await f.session.prompt("A ".repeat(1000));
		await f.session.prompt("B ".repeat(100));
		const before = f.requests.length;
		let state: any, promise: Promise<boolean> | undefined;
		bus.emit("pi-provider-compaction:cache-state", { context, respond: (value: any) => { state = value; } });
		bus.emit("pi-provider-compaction:compact-cached", {
			context, cycle: state.cycle, isCurrent: () => authorized,
			run: async () => { await f.session.compact(); return true; },
			respond: (value: Promise<boolean>) => { promise = value; },
		});
		await expect(promise).rejects.toThrow();
		expect(f.requests).toHaveLength(before + (phase === "during" || phase === "in-flight revocation" ? 1 : 0));
		if (phase === "in-flight revocation") expect(aborted).toBe(true);
		if (phase === "during") expect(f.manager.getBranch().reverse().find((entry) => entry.type === "custom" && entry.customType === "pi-provider-compaction:diagnostic")).toMatchObject({
			data: { status: "cached-only cancelled: compaction ownership or input changed", usage: { cacheRead: 15 }, usageByPath: { cached: { cacheRead: 15 } } },
		});
		expect(f.manager.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
		expect(f.errors).toEqual([]);
	} finally { await f.close(); }
});
