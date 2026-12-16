import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { normalizeContext, registerSessionResourceCleanup, type Model, type ProviderHeaders, type ProviderStreamOptions, type SimpleStreamOptions, type TranscriptContext, type Usage } from "@earendil-works/pi-ai";
import { compact, convertToLlm, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { cacheConfig, cachedSummary, captureCachedRequest, finishCachedRequest, requestCacheState, sameCachedPrompt, supportsCachedSummary, withFileTracking, type CachedRequest, type RequestIdentity } from "./cached-summary";
import { bindUsageHeaders, installObserver, type InstalledObserver, type ObserveRequest } from "./provider";
import { serveUsageObservers } from "./usage-observer";
import { capturePreparedRequest, equal, requestPolicy, selectCoveredPrefix, substituteSummary, summarySlot, type CaptureRejection, type PreparedRequest } from "./replay";
import { isObject, NativeCompactionValidationError, requestProviderCompaction, resolveNativeProtocol, supportsResponsesApi, validateCompactedOutput, type NativeProtocol, type ResponseItem } from "./protocol";

export const NATIVE_COMPACTION_TYPE = "pi-provider-compaction/openai-responses";
export const NATIVE_COMPACTION_VERSION = 3;
export const NATIVE_COMPACTION_SUMMARY = "This context was compacted using the provider's native OpenAI Responses state.";

export interface NativeIdentity {
	endpoint: string;
	organization?: string;
	project?: string;
	accountId?: string;
	azureApiVersion?: string;
	azureDeployment?: string;
}
export interface NativeCompactionDetails {
	type: typeof NATIVE_COMPACTION_TYPE;
	version: 1 | 2 | 3;
	provider: string;
	api: string;
	model: string;
	protocol: NativeProtocol;
	identity?: NativeIdentity;
	output: ResponseItem[];
	nativeUsage?: Usage;
	portableUsage?: Usage;
	usage?: Usage;
	readFiles?: string[];
	modifiedFiles?: string[];
	coverage?: {
		kind: "summarized-prefix";
		firstKeptEntryId: string;
		sourceLeafId: string;
		sourceHash: string;
		policyHash: string;
		inputHash: string;
		runtimeId: string;
	};
}

export const supportsNativeCompaction = supportsResponsesApi;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const transcript = (messages: AgentMessage[]): TranscriptContext => normalizeContext({ messages: convertToLlm(messages) });

/** Legacy state is inspectable, but its whole-window coverage is never replayed as v3. */
export function readNativeCompactionDetails(value: unknown): NativeCompactionDetails | undefined {
	if (!isObject(value) || value.type !== NATIVE_COMPACTION_TYPE || (value.version !== 1 && value.version !== 2 && value.version !== 3)) return;
	if (typeof value.provider !== "string" || typeof value.api !== "string" || typeof value.model !== "string") return;
	const protocol = value.version === 1 ? "responses-compact" : value.protocol;
	if (protocol !== "responses-compact" && protocol !== "remote-v2") return;
	try {
		const output = validateCompactedOutput(value);
		if (value.version === 3) {
			const coverage = value.coverage;
			if (!isObject(coverage) || coverage.kind !== "summarized-prefix") return;
			for (const field of ["firstKeptEntryId", "sourceLeafId", "sourceHash", "policyHash", "inputHash", "runtimeId"]) {
				if (typeof coverage[field] !== "string" || !coverage[field]) return;
			}
			if (!isObject(value.identity) || typeof value.identity.endpoint !== "string") return;
		}
		return { ...structuredClone(value), protocol, output } as unknown as NativeCompactionDetails;
	} catch { return; }
}

function latestCompaction(branch: readonly SessionEntry[]) {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type === "compaction") return entry;
	}
	return undefined;
}

function header(headers: ProviderHeaders | undefined, name: string): string | undefined {
	const value = Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];
	return typeof value === "string" && value ? value : undefined;
}
function identity(model: Model<any>, options: ProviderStreamOptions | SimpleStreamOptions): NativeIdentity {
	const azure = model.api === "azure-openai-responses";
	const azureBase = options.env?.AZURE_OPENAI_BASE_URL || (options.env?.AZURE_OPENAI_RESOURCE_NAME ? `https://${options.env.AZURE_OPENAI_RESOURCE_NAME}.openai.azure.com/openai/v1` : undefined);
	const url = new URL(azure ? azureBase ?? model.baseUrl : model.baseUrl);
	url.username = ""; url.password = ""; url.search = ""; url.hash = "";
	let accountId = header(options.headers, "chatgpt-account-id");
	if (!accountId && model.api === "openai-codex-responses" && options.apiKey) {
		try {
			const token = JSON.parse(Buffer.from(options.apiKey.split(".")[1]!, "base64url").toString("utf8"));
			const id = token["https://api.openai.com/auth"]?.chatgpt_account_id;
			if (typeof id === "string") accountId = id;
		} catch { /* A malformed credential is left to the provider, never persisted. */ }
	}
	const map = options.env?.AZURE_OPENAI_DEPLOYMENT_NAME_MAP?.split(",").map((entry) => entry.split("=").map((part) => part.trim()));
	return {
		endpoint: url.toString().replace(/\/+$/, ""),
		organization: header(options.headers, "openai-organization"),
		project: header(options.headers, "openai-project"),
		accountId,
		azureApiVersion: azure ? options.env?.AZURE_OPENAI_API_VERSION ?? "v1" : undefined,
		azureDeployment: azure ? map?.find(([id]) => id === model.id)?.[1] ?? model.id : undefined,
	};
}
function combineUsage(first: Usage | undefined, second: Usage | undefined): Usage | undefined {
	if (!first) return second;
	if (!second) return first;
	const result = structuredClone(first);
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) result[key] += second[key];
	for (const key of ["reasoning", "cacheWrite1h"] as const) if (first[key] !== undefined || second[key] !== undefined) result[key] = (first[key] ?? 0) + (second[key] ?? 0);
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) result.cost[key] += second.cost[key];
	result.cost.totalFromProvider = first.cost.totalFromProvider === true && second.cost.totalFromProvider === true;
	return result;
}

function supportedRouteOptions(model: Model<any>, options: ProviderStreamOptions | SimpleStreamOptions): boolean {
	if (model.api !== "azure-openai-responses") return true;
	const extra = options as ProviderStreamOptions;
	if (["azureBaseUrl", "azureResourceName", "azureApiVersion", "azureDeploymentName"].some((key) => extra[key] !== undefined)) return false;
	return !["AZURE_OPENAI_BASE_URL", "AZURE_OPENAI_RESOURCE_NAME", "AZURE_OPENAI_API_VERSION", "AZURE_OPENAI_DEPLOYMENT_NAME_MAP"].some((key) => process.env[key] !== undefined && options.env?.[key] === undefined);
}

interface Captured extends RequestIdentity {
	prepared: PreparedRequest;
	options: (ProviderStreamOptions | SimpleStreamOptions) & { serviceTier?: string };
	routeHash: string;
	policyHash: string;
}
/** Native and cached eligibility are independent, but share one publication lifetime. */
interface Observation {
	native?: Captured;
	cached?: CachedRequest;
	nativeRejection?: CaptureRejection;
}
interface Active {
	entryId: string;
	summary: string;
	branchLength: number;
	branchHash: string;
	routeHash: string;
	policyHash: string;
	/** Model field of the prepared payload; a request hook rewrite invalidates native state. */
	payloadModel?: string;
}

interface CachedAttempt {
	sessionId: string;
	cycle: string;
	isCurrent(): boolean;
	signal?: AbortSignal;
}

type RequestPath = "cached" | "standard" | "native";

export default function (pi: ExtensionAPI): void {
	register(pi);
}

// For the standalone idle scheduler: capture the foreground cache, but never
// take over manual/automatic summaries or acquire native checkpoints.
export function registerIdleCache(pi: ExtensionAPI, context: ExtensionContext): void {
	register(pi, context);
}

function register(pi: ExtensionAPI, idleContext?: ExtensionContext): void {
	const idleOnly = !!idleContext;
	// Evidence is deliberately process/session-local. A reload cannot prove unchanged
	// hook/privacy policy, even if the visible summary text happens to match.
	// Older hosts in the native adapter's supported range lack getSettings.
	// Keep their existing native path; cache preferences require that host API.
	const configuration = () => typeof pi.getSettings === "function" ? cacheConfig(pi.getSettings()) : { cachedSummaries: false, nativeCheckpoints: true, cacheRetention: undefined };
	const secret = randomBytes(32);
	const routeDigest = (value: unknown) => createHmac("sha256", secret).update(JSON.stringify(value)).digest("hex");
	let runtimeId = randomUUID();
	let ctx: ExtensionContext | undefined;
	let usageObservers = serveUsageObservers(pi, () => ctx);
	let observation: Observation | undefined;
	let compactionRequest = false;
	let cachedAttempt: CachedAttempt | undefined;
	let lastOutcome: { path: string; elapsedMs: number; elapsedMsByPath: Partial<Record<RequestPath, number>>; usage?: Usage; reason?: string } | undefined;
	let active: Active | undefined;
	let pending: { details: NativeCompactionDetails; capture: Captured; summary: string } | undefined;
	let observer: InstalledObserver | undefined;
	let unregisterCleanup: (() => void) | undefined;
	let lifetime = new AbortController();
	let requestSequence = 0;
	let fallbackReason: string | undefined;
	const fallback = (reason: string) => { fallbackReason = reason; };
	const invalidate = () => {
		const retired = lifetime;
		lifetime = new AbortController();
		runtimeId = randomUUID(); observation = undefined; active = undefined; pending = undefined;
		retired.abort();
	};
	const retire = () => {
		usageObservers.clear();
		invalidate();
		const installed = observer;
		observer = undefined; ctx = undefined;
		unregisterCleanup?.(); unregisterCleanup = undefined;
		installed?.remove();
		lastOutcome = undefined;
	};
	pi.on("before_provider_headers", (event, context) => {
		bindUsageHeaders(event.headers, context.sessionManager.getSessionId());
		// Lazy API loading or catalog refresh can recompose effective providers
		// between auxiliary calls that have no before_agent_start boundary.
		usageObservers.ready(context);
	});
	const route = (model: Model<any>, options: ProviderStreamOptions | SimpleStreamOptions) => routeDigest({ model, apiKey: options.apiKey, headers: options.headers, env: options.env });
	const unchanged = (branch: readonly SessionEntry[], length: number, hash: string) => branch.length >= length && digest(branch.slice(0, length)) === hash && !branch.slice(length).some((entry) => entry.type === "context_edit");

	const cacheState = (context: ExtensionContext) => {
		const cache = observation?.cached;
		let reason: string | undefined;
		if (!configuration().cachedSummaries) reason = "cached summaries disabled";
		if (!reason && cache && !observer?.isInstalled()) reason = "request observer no longer owned";
		else if (!reason && cache && (cache.sessionId !== context.sessionManager.getSessionId() || context.model?.id !== cache.model.id || context.model?.provider !== cache.model.provider || context.model?.api !== cache.model.api || context.modelRegistry.getProvider(cache.model.provider) !== cache.provider || !unchanged(context.sessionManager.getBranch(), cache.branchLength, cache.branchHash))) reason = "cache snapshot no longer matches session/model/history";
		return requestCacheState(cache, reason);
	};
	const removeCacheState = pi.events.on("pi-provider-compaction:cache-state", (request) => {
		if (!isObject(request) || !isObject(request.context) || typeof request.respond !== "function") return;
		try { request.respond(cacheState(request.context as unknown as ExtensionContext)); } catch { /* Stale requester. */ }
	});
	const removeCached = pi.events.on("pi-provider-compaction:compact-cached", (request) => {
		if (!isObject(request) || !isObject(request.context) || typeof request.respond !== "function" || typeof request.run !== "function" || typeof request.isCurrent !== "function") return;
		const context = request.context as unknown as ExtensionContext;
		const run = request.run as () => Promise<boolean>;
		const authorized = request.isCurrent as () => boolean;
		const execute = async () => {
			const state = cacheState(context);
			if (cachedAttempt || !state.available || state.cycle !== request.cycle || !context.isIdle() || context.hasPendingMessages() || !authorized()) return false;
			const ticket = lifetime;
			const attempt: CachedAttempt = {
				sessionId: context.sessionManager.getSessionId(), cycle: state.cycle,
				isCurrent: () => {
					try {
						return cachedAttempt === attempt && lifetime === ticket &&
							context.sessionManager.getSessionId() === attempt.sessionId &&
							!context.hasPendingMessages() && authorized();
					} catch { return false; }
				},
			};
			cachedAttempt = attempt;
			try { return await run(); }
			finally { if (cachedAttempt === attempt) cachedAttempt = undefined; }
		};
		request.respond(execute());
	});
	pi.on("session_shutdown", () => { removeCacheState(); removeCached(); });

	const observe: ObserveRequest = (model, context, options) => {
		const owner = ctx;
		if (!owner) return;
		let manager: ExtensionContext["sessionManager"];
		try { manager = owner.sessionManager; }
		catch {
			// Bare SDK dispose() invalidates contexts without session_shutdown.
			// Retire the owned registration before dispatching another session.
			retire();
			return;
		}
		if (options.sessionId !== manager.getSessionId()) return;
		if (compactionRequest) return;
		if (!supportsNativeCompaction(model) && !supportsCachedSummary(model)) return;
		if (!options.onPayload) return;
		// The Azure adapter also accepts API-specific overrides and process-env
		// fallbacks. Those must not silently select a route absent from our evidence.
		if (!supportedRouteOptions(model, options)) return;
		const ticket = lifetime;
		const startedAt = Date.now();
		const sequence = ++requestSequence;
		const config = configuration();
		const nativeEnabled = !idleOnly && config.nativeCheckpoints && supportsNativeCompaction(model);
		const cachedEnabled = config.cachedSummaries && supportsCachedSummary(model);
		if (!nativeEnabled) active = undefined;
		if (!nativeEnabled && !cachedEnabled) {
			observation = undefined;
			if (config.cacheRetention === undefined) return;
			return Object.assign((payload: unknown) => payload, { cacheRetention: config.cacheRetention });
		}
		const effectiveOptions = { ...options, ...(config.cacheRetention === undefined ? {} : { cacheRetention: config.cacheRetention }) };
		let candidate: CachedRequest | undefined;
		let observed: Observation | undefined;
		const branch = manager.getBranch();
		const branchHash = digest(branch);
		const canonical = transcript(manager.buildSessionProjection().messages);
		const current = () => {
			if (sequence !== requestSequence || lifetime !== ticket || ctx !== owner || options.signal?.aborted || !supportedRouteOptions(model, options)) return false;
			try { return unchanged(owner.sessionManager.getBranch(), branch.length, branchHash); }
			catch { retire(); return false; }
		};
		const handler = async (payload: unknown) => {
			if (!current()) return payload;
			// A matching one-token refresh is speculative. Don't consume the
			// foreground capture while resolving its credentials.
			const prior = observation;
			const prompt = prior?.cached ?? prior?.native?.prepared;
			const refresh = options.maxTokens === 1 && prompt && equal(prompt.context, context) && sameCachedPrompt(prompt.payload, payload, model.api);
			const evidence: Observation = { cached: prior?.cached };
			observed = evidence;
			if (!refresh) observation = evidence;
			candidate = undefined;
			const auth = await owner.modelRegistry.getApiKeyAndHeaders(model);
			if (!current() || observation !== (refresh ? prior : evidence)) return payload;
			// A registry lookup after payload hooks must describe the credentials used by
			// THIS request, not a newly rotated account. Header/env rewrites without an
			// exact auth correspondence are deliberately ineligible.
			const normalizedHeaders = (headers: ProviderHeaders | undefined) => Object.entries(headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]).sort(([a], [b]) => String(a).localeCompare(String(b)));
			if (!auth.ok || auth.apiKey !== options.apiKey || (auth.baseUrl ?? model.baseUrl) !== model.baseUrl || !equal(normalizedHeaders(auth.headers), normalizedHeaders(options.headers)) || !equal(auth.env ?? {}, options.env ?? {})) {
				if (!refresh) { active = undefined; evidence.cached = undefined; }
				return payload;
			}
			const provider = owner.modelRegistry.getProvider(model.provider);
			if (!provider) return payload;
			observation = evidence;
			const identity: RequestIdentity = { model, provider, sessionId: manager.getSessionId(), branchLength: branch.length, branchHash, authHash: routeDigest(auth) };
			if (cachedEnabled) {
				const cache = evidence.cached;
				const warming = refresh && cache && cache.authHash === identity.authHash;
				candidate = warming ? { ...cache!, replay: undefined, startedAt, cycle: randomUUID(), usage: undefined, expiresAt: undefined } : captureCachedRequest({
					...identity, context, canonical, options: effectiveOptions, startedAt,
				}, payload);
				if (!warming) evidence.cached = undefined;
			}
			if (!nativeEnabled) return payload;
			const routeHash = route(model, options);
			const prepared = capturePreparedRequest(model, context, canonical, payload, (reason) => { evidence.nativeRejection = reason; });
			if (!prepared) { active = undefined; return payload; }
			const policyHash = digest(requestPolicy(model, prepared));
			const latest = latestCompaction(branch);
			const payloadModel = isObject(payload) && typeof payload.model === "string" ? payload.model : undefined;
			let result = payload;
			if (active && latest?.id === active.entryId && latest.summary === active.summary && active.payloadModel === payloadModel && unchanged(branch, active.branchLength, active.branchHash) && active.routeHash === routeHash && active.policyHash === policyHash) {
				const details = readNativeCompactionDetails(latest.details);
				const projection = owner.sessionManager.buildSessionProjection();
				const contribution = projection.entries.find((entry) => entry.sourceEntry.id === latest.id);
				const prefix = contribution ? transcript(contribution.messages) : undefined;
				const slot = prefix ? summarySlot(model, prepared, prefix) : undefined;
				if (details?.version === 3 && details.coverage?.runtimeId === runtimeId && details.coverage.firstKeptEntryId === latest.firstKeptEntryId && slot !== undefined) {
					const replaced = substituteSummary(payload, slot, prepared.portableInput[slot]!, details.output);
					if (replaced) {
						result = replaced;
						prepared.payload = structuredClone(replaced);
						prepared.replacement = { index: slot, count: details.output.length };
						// Only our own validated substitution can pair the warm wire prefix
						// with its exact readable checkpoint. Never infer one from opaque input.
						if (candidate) {
							candidate.replay = { input: prepared.payload.input, slot };
						}
						evidence.cached = undefined;
					} else active = undefined;
				} else active = undefined;
			} else active = undefined;
			evidence.native = {
				...identity, prepared, model: structuredClone(model), routeHash, policyHash,
				options: { cacheRetention: effectiveOptions.cacheRetention, apiKey: options.apiKey, headers: structuredClone(options.headers), env: structuredClone(options.env), fetch: options.fetch, ...(typeof (options as { serviceTier?: unknown }).serviceTier === "string" ? { serviceTier: (options as { serviceTier: string }).serviceTier } : {}) },
			};
			return result;
		};
		return Object.assign(handler, {
			cacheRetention: config.cacheRetention,
			complete: (message: Parameters<typeof finishCachedRequest>[1]) => {
				if (!candidate || !observed || observation !== observed || !current()) return;
				finishCachedRequest(candidate, message);
				if (candidate.usage) observed.cached = candidate;
			},
		});
	};

	const install = (context: ExtensionContext) => {
		ctx = context;
		if (observer?.provider === context.model?.provider && observer?.api === context.model?.api && observer?.isInstalled()) return;
		if (observer) { invalidate(); observer.remove(); observer = undefined; }
		if (!supportsNativeCompaction(context.model) && !supportsCachedSummary(context.model)) return;
		observer = installObserver(pi, context, observe);
	};
	const start = (context: ExtensionContext) => {
		retire();
		usageObservers.dispose();
		usageObservers = serveUsageObservers(pi, () => ctx);
		install(context);
		usageObservers.ready(context);
		const sessionId = context.sessionManager.getSessionId();
		// AgentSession.dispose() cleans session resources even without emitting
		// session_shutdown. The captured registry keeps owned cleanup usable.
		unregisterCleanup = registerSessionResourceCleanup((disposedId) => {
			if (disposedId === undefined || disposedId === sessionId) { retire(); usageObservers.dispose(); }
		});
		if (idleOnly) return;
		const latest = latestCompaction(context.sessionManager.getBranch());
		if (latest?.summary === NATIVE_COMPACTION_SUMMARY) context.ui.notify("Legacy native compaction has no portable summary. Native replay is disabled; recover from earlier history or start a new session.", "warning");
	};
	pi.on("session_start", (_event, context) => start(context));
	if (idleContext) start(idleContext);
	pi.on("before_agent_start", (_event, context) => { install(context); usageObservers.ready(context); });
	pi.on("model_select", (_event, context) => { invalidate(); install(context); usageObservers.ready(context); });
	pi.on("session_tree", () => { invalidate(); });
	pi.on("session_shutdown", () => { retire(); usageObservers.dispose(); });
	// Privacy-policy owners must invalidate before changing a policy that can affect
	// hidden covered history. Arbitrary dynamic privacy compositions are unsupported.
	const removeInvalidation = pi.events.on("pi-provider-compaction:invalidate", invalidate);
	pi.on("session_shutdown", () => { if (typeof removeInvalidation === "function") removeInvalidation(); });

	pi.on("session_before_compact", async (event, context) => {
		if (idleOnly && !cachedAttempt) return;
		const began = Date.now(), ticket = lifetime;
		const sessionId = context.sessionManager.getSessionId();
		fallbackReason = observation?.nativeRejection;
		const attempt = cachedAttempt;
		const capture = !attempt && configuration().nativeCheckpoints ? observation?.native : undefined;
		const state = cacheState(context);
		const cached = state.available ? observation?.cached : undefined;
		observation = undefined; pending = undefined;
		const usageByPath: Partial<Record<RequestPath, Usage>> = {};
		const elapsedMsByPath: Partial<Record<RequestPath, number>> = {};
		const cancelled = (reason = "compaction ownership or input changed") => {
			const usage = combineUsage(combineUsage(usageByPath.cached, usageByPath.standard), usageByPath.native);
			// A cancelled attempt has no checkpoint to carry its known bill. Retain
			// that usage in the existing session diagnostic, not a command-only cache.
			if (usage && ticket === lifetime && ctx) {
				try {
					if (ctx.sessionManager.getSessionId() === sessionId) pi.appendEntry("pi-provider-compaction:diagnostic", { status: `${attempt ? "cached-only cancelled" : "cancelled"}: ${reason}`, usage, usageByPath, elapsedMsByPath });
				} catch { /* A disposed session cannot accept a diagnostic. */ }
			}
			return { cancel: true as const };
		};
		const reject = (reason: string) => {
			fallback(reason);
			return attempt ? cancelled(reason) : undefined;
		};
		// The provider may run before the companion's handler. Share its live
		// ownership/input guard instead of paying for work that a later handler cancels.
		if (attempt) {
			if (event.reason !== "manual" || !attempt.isCurrent() || !cached || cached.cycle !== attempt.cycle || attempt.signal && attempt.signal !== event.signal) return reject("cached-only transaction no longer authorized");
			attempt.signal = event.signal;
		}
		if (!context.model) return reject("no active model");
		if (event.signal.aborted) return reject("compaction aborted");
		if (!capture && !cached) return reject(fallbackReason ?? (state.cycle ? state.reason : "no eligible snapshot"));
		const branch = context.sessionManager.getBranch();
		const branchHash = digest(branch);
		const source = cached ?? capture!;
		if (context.sessionManager.getSessionId() !== source.sessionId || !equal(branch, event.branchEntries) || !unchanged(branch, source.branchLength, source.branchHash)) return reject("history/session changed since capture");
		const sameRoute = () => context.model?.id === source.model.id && context.model?.provider === source.model.provider && context.model?.api === source.model.api &&
			observer?.isInstalled() === true && context.modelRegistry.getProvider(source.model.provider) === source.provider;
		// Catalog recomposition or a successor stream can detach our snapshot while
		// idle. No request has been sent; leave ordinary compaction to Pi.
		if (!sameRoute()) return reject("provider route changed since capture");
		const lost = new AbortController();
		const signal = AbortSignal.any([event.signal, ticket.signal, lost.signal]);
		const current = () => ticket === lifetime && !signal.aborted && (!attempt || attempt.isCurrent()) && supportedRouteOptions(source.model, source.options) &&
			sameRoute() && unchanged(context.sessionManager.getBranch(), branch.length, branchHash);
		// Abort transports when ownership changes, not just after a paid response.
		// Pending input and branch edits have no dedicated cancellation event.
		const dispatch = async <T>(path: RequestPath, run: (signal: AbortSignal) => Promise<T>) => {
			let leaf = branch.at(-1)?.id;
			const watch = setInterval(() => {
				try {
					const next = context.sessionManager.getLeafId();
					if ((attempt && !attempt.isCurrent()) || !sameRoute() || (next !== leaf && !current())) lost.abort();
					leaf = next ?? undefined;
				} catch { lost.abort(); }
			}, 250);
			const started = performance.now();
			try { return await run(signal); }
			finally {
				clearInterval(watch);
				elapsedMsByPath[path] = Math.round(performance.now() - started);
			}
		};
		const auth = await context.modelRegistry.getApiKeyAndHeaders(context.model);
		if (!current()) return cancelled();
		if (!auth.ok || routeDigest(auth) !== source.authHash) return reject("auth changed since capture");
		const protocol = capture ? resolveNativeProtocol(context.model) : undefined;
		let input: ResponseItem[] | undefined;
		if (capture && protocol && unchanged(branch, capture.branchLength, capture.branchHash) && source.authHash === capture.authHash) {
			const projection = context.sessionManager.buildSessionProjection();
			const boundary = projection.entries.findIndex((entry) => entry.sourceEntry.id === event.preparation.firstKeptEntryId);
			if (boundary >= 0) input = selectCoveredPrefix(capture.model, capture.prepared, transcript(projection.entries.slice(0, boundary).flatMap((entry) => entry.messages)), fallback);
		}
		let portable: Awaited<ReturnType<typeof compact>> | undefined;
		let summaryPath = "standard";
		let summaryReason: string | undefined;
		if (cached) {
			compactionRequest = true;
			try {
				const result = await dispatch("cached", signal => cachedSummary(cached, context, event.preparation, event.customInstructions, signal, current));
				portable = result.result;
				usageByPath.cached = result.usage;
				summaryReason = result.reason;
				if (portable) summaryPath = "cached";
			} finally { compactionRequest = false; }
			if (!current()) return cancelled();
		}
		const rejection = [fallbackReason, summaryReason].filter(Boolean).join("; ") || undefined;
		if (!portable) {
			if (attempt) return cancelled(summaryReason ?? "warm cache unavailable");
			// Without native coverage or a dispatched cached attempt, Pi can own fallback.
			if (!input && !usageByPath.cached) return reject(rejection ?? "native coverage unavailable");
			try {
				portable = await dispatch("standard", signal => compact(event.preparation, source.model, auth.apiKey, auth.headers as Record<string, string> | undefined, event.customInstructions, signal, context.thinkingLevel, (model, transcript, options) => {
					// Pi may throw on a truncated/tool-call reply or a failed second
					// split-turn summary before returning any of the reported usage.
					const stream = source.provider.streamSimple(model, transcript, options);
					void stream.result().then(message => {
						usageByPath.standard = combineUsage(usageByPath.standard, message.usage);
					}).catch(() => {});
					return stream;
				}, auth.env, undefined, undefined, source.sessionId));
				portable = withFileTracking(portable, event.preparation);
				usageByPath.standard ??= portable.usage;
				portable.usage = combineUsage(usageByPath.cached, usageByPath.standard);
			} catch {
				if (!current()) return cancelled();
				// Returning undefined here would ask Pi to retry a standard summary
				// that we already attempted, and would lose the known cached bill.
				return cancelled("portable summary generation failed");
			}
		}
		if (!current() || !portable.summary.trim() || portable.summary === NATIVE_COMPACTION_SUMMARY) return cancelled();
		const outcome = (path: string, result: typeof portable, reason?: string) => {
			lastOutcome = { path, elapsedMs: Date.now() - began, elapsedMsByPath, usage: result!.usage, reason };
			result!.details = { ...(isObject(result!.details) ? result!.details : {}), providerCompaction: lastOutcome };
			return { compaction: result! };
		};
		if (!capture || !protocol || !input) {
			return outcome(summaryPath, portable, rejection);
		}
		const portableUsage = portable.usage;
		try {
			const freshAuth = await context.modelRegistry.getApiKeyAndHeaders(context.model);
			if (!current()) return cancelled();
			if (!configuration().nativeCheckpoints) return outcome(summaryPath, portable, "native checkpoints disabled");
			if (!freshAuth.ok || routeDigest(freshAuth) !== capture.authHash) { fallback("auth changed after portable generation"); return outcome(summaryPath, portable, "native auth changed"); }
			let native: Awaited<ReturnType<typeof requestProviderCompaction>>;
			compactionRequest = true;
			try {
				native = await dispatch("native", signal => requestProviderCompaction({
					provider: capture.provider, model: capture.model, context: capture.prepared.context,
					input, preparedPayload: capture.prepared.payload, protocol,
					apiKey: capture.options.apiKey, headers: capture.options.headers, env: capture.options.env,
					signal, isCurrent: current, fetch: capture.options.fetch, sessionId: source.sessionId, cacheRetention: capture.options.cacheRetention,
					...(capture.options.serviceTier === undefined ? {} : { serviceTier: capture.options.serviceTier }),
				}));
			} finally { compactionRequest = false; }
			// Both requests have completed. Preserve the bill even if the final
			// route lookup throws or the checkpoint cannot be committed.
			usageByPath.native = native.usage;
			portable.usage = combineUsage(native.usage, portableUsage);
			if (!current()) return cancelled();
			const finalAuth = await context.modelRegistry.getApiKeyAndHeaders(context.model);
			if (!current()) return cancelled();
			if (!finalAuth.ok || routeDigest(finalAuth) !== capture.authHash) {
				fallback("auth changed after native generation");
				return outcome(summaryPath, portable, "native auth changed");
			}
			const details: NativeCompactionDetails = {
				...(isObject(portable.details) ? portable.details : {}),
				type: NATIVE_COMPACTION_TYPE, version: 3, provider: capture.model.provider, api: capture.model.api, model: capture.model.id,
				protocol, identity: identity(capture.model, capture.options), output: native.output,
				nativeUsage: native.usage, portableUsage,
				coverage: { kind: "summarized-prefix", firstKeptEntryId: portable.firstKeptEntryId, sourceLeafId: branch.at(-1)!.id, sourceHash: branchHash, policyHash: capture.policyHash, inputHash: digest(input), runtimeId },
			};
			const result = outcome(`${summaryPath} + native`, { ...portable, details }, summaryReason ?? (cached ? undefined : state.reason));
			pending = { details: result.compaction.details as NativeCompactionDetails, capture, summary: portable.summary };
			return result;
		} catch (error) {
			if (error instanceof NativeCompactionValidationError && error.usage !== undefined) {
				usageByPath.native = error.usage;
				portable.usage = combineUsage(error.usage, portableUsage);
			}
			if (!current()) return cancelled();
			fallback("native acquisition or validation failed");
			return outcome(summaryPath, portable, "native acquisition or validation failed");
		}
	});
	pi.on("session_compact", (event, context) => {
		if (idleOnly) { observation = undefined; return; }
		const branch = context.sessionManager.getBranch();
		// Some Pi versions find the event entry by summary text, which can point to
		// an older compaction. Use the current branch and still verify ownership below.
		const entry = latestCompaction(branch);
		const recorded = isObject(entry?.details) ? entry.details.providerCompaction : undefined;
		const owned = isObject(recorded) && equal(recorded, lastOutcome);
		if (!owned && !fallbackReason && readNativeCompactionDetails(entry?.details)?.version !== 3) fallback("another handler supplied the committed result");
		// Only static diagnostics are persisted, never request/auth data or error text.
		if (fallbackReason) pi.appendEntry("pi-provider-compaction:diagnostic", { status: `portable: ${fallbackReason}` });
		active = undefined; observation = undefined;
		const candidate = pending; pending = undefined;
		if (!candidate || !entry || entry.summary !== event.compactionEntry.summary || !equal(entry.details, candidate.details) || entry.summary !== candidate.summary) return;
		const coverage = candidate.details.coverage;
		const index = branch.indexOf(entry);
		if (!coverage || entry.firstKeptEntryId !== coverage.firstKeptEntryId || entry.parentId !== coverage.sourceLeafId || digest(branch.slice(0, index)) !== coverage.sourceHash) return;
		active = {
			entryId: entry.id,
			summary: candidate.summary,
			branchLength: index + 1,
			branchHash: digest(branch.slice(0, index + 1)),
			routeHash: candidate.capture.routeHash,
			policyHash: candidate.capture.policyHash,
			...(typeof candidate.capture.prepared.payload.model === "string" ? { payloadModel: candidate.capture.prepared.payload.model } : {}),
		};
	});
	pi.on("session_compact_failed", () => { pending = undefined; observation = undefined; });
}
