# pi-provider-compaction

Experimental cache-aware compaction for [Pi](https://github.com/earendil-works/pi), with portable summaries and optional provider-native checkpoints. Minimum runtime: Pi 0.87.0. Development checks target Pi 1.10.0.

**Experimental; qualified backend probes are not production validation.** Real runner/adapter fixtures and live DeepSeek, MiMo and Codex probes pass, with the preservation and cache-hit qualifications below. Broader backend and deployment validation remains incomplete.

[pi-compactor](https://github.com/nijaru/pi-compactor) owns ordinary compaction timing and continuation. `pi-idle-compaction` owns idle scheduling. This extension owns cached summary generation, native request capture, prefix coverage, persistence and replay. It does not change `/fast` or account reporting.

## Install

```sh
pi install npm:@nijaru/pi-provider-compaction
```

## Supported integration

Pi has replacement provider registration, not composable middleware. This extension only installs request observation where it can preserve the existing provider contract:

- **Registered native base providers:** both streaming methods are decorated; authentication, catalogs, filtering, refresh and deferred methods stay with the original provider. `models.json` remains above that base.
- **Existing static legacy `streamSimple` registrations:** the original callback and configuration are retained. This includes `pi-fast-mode`'s Codex registration.
- **Built-in and composed providers (including mixed-API catalogs):** the existing provider object's full and simple streaming methods are leased separately, without re-registering the provider or rebuilding auth/catalog configuration. Each original method retains its receiver. Cleanup restores only still-owned methods; replacing the provider revokes observation until it is reacquired.

Sessions sharing a model runtime share observation dispatchers, not their captured histories. Leases are scoped to the provider/API dispatch path, including models.json APIs that bypass a native base. Releasing one session's lease leaves the others active; the final lease restores the original provider.

With the current `pi-peak-hours` companion, the same dispatcher applies request-scoped pricing before terminal usage reaches consumers or cache evidence. This covers foreground responses, warming, portable/native compaction and branch summaries without stacking competing provider wrappers. The SDK's header-record identity establishes ownership for summaries with independent routing IDs; no header content is read, copied or changed. Unknown ownership stays unadjusted. Prices remain estimates, not invoices.

**Upgrading to 0.0.24:** On Pi versions with `getSettings`, native checkpoints are now opt-in. The default keeps a readable summary across model switches without paying for a second generation. To retain the previous hybrid behavior, set `providerCompaction.nativeCheckpoints` to `true` in `settings.json`. A native request runs after the portable summary succeeds and can incur a separate cache miss. Idle compaction never requests one.

For an eligible native request, protocol selection is automatic:

| Pi API | Native protocol |
| --- | --- |
| `openai-responses` | `POST .../responses/compact` |
| `azure-openai-responses` | The same endpoint, preserving Pi's Azure URL/query/auth |
| `openai-codex-responses` | Codex Remote V2 using `compaction_trigger` |

An API name does not prove its backend supports that protocol. Failed attempts return the already-produced portable summary; no other provider or protocol is probed. In-stream `context_management` remains unsupported.

## Cached portable summaries

On a successful request with reported cache reads or writes, the extension can reuse the same model, prompt, tools, reasoning settings and cache routing for a summary. This works independently of native checkpoints: DeepSeek and Xiaomi’s OpenAI-compatible APIs, Anthropic Messages, Gemini, and Vertex AI can all use cached portable summaries. Other models on these APIs (including gateway routes) qualify only if the adapter reports cache usage and the captured prefix can be verified. Gemini and Vertex reuse implicit cache hits; the extension does not create, manage, or replay explicit `cachedContent` resources.

The summary request extends the captured logical prompt, rather than serializing tool results into Pi's 2,000-character excerpts. A final payload check preserves the existing prefix and request policy. The instruction quotes the retained boundary, separates verified progress from plans, and asks for user constraints in their original wording. The latest assistant response can remain outside the request when it is in the retained suffix. Coverage that cannot be mapped safely uses ordinary Pi compaction. Summary output uses the adapter's model limit and context clamp; `compaction.reserveTokens` controls when compaction starts, not how long its summary may be.

`settings.json` preferences:

```json
{
  "providerCompaction": {
    "cachedSummaries": true,
    "nativeCheckpoints": false
  }
}
```

These are the defaults on hosts exposing Pi's `getSettings` API; older hosts retain native compaction with cached summaries disabled. Optional `cacheRetention` accepts `"short"`, `"long"`, or `"none"`; omission inherits Pi/provider behavior. Retention is applied per request, not through process-wide environment changes. A longer tier can increase cache-write charges and only works where the adapter/backend supports it.

Summary requests reuse prompt caching without advancing the foreground conversation's continuation state, including when a summary is discarded. Codex summaries use SSE because its WebSocket adapter can update the foreground continuation even when continuation is disabled in the request options.

Native requests inherit the foreground cache retention setting. After native replay, a cached summary reuses the exact request prefix and appends the readable checkpoint it replaced. This requires a verified pair from the current session. An opaque checkpoint alone does not qualify.

A cache hit is best effort, not a promised saving. Expiry estimates use the model's declared `promptCache` lifetime for the active tier, measured conservatively from request dispatch. Missing lifetimes remain unknown: DeepSeek, for example, [documents best-effort eviction over hours to days](https://api-docs.deepseek.com/guides/kv_cache/), not a predictable expiry. Pi's successful warmer requests refresh the observed cycle and estimated expiry.

To request a portable summary only, read the current cycle from `pi-provider-compaction:cache-state`, then emit `pi-provider-compaction:compact-cached` with `{ context, cycle, isCurrent, run, respond }`. The caller supplies a live ownership guard (`isCurrent`) and a `run` callback that starts one manual compaction and awaits it. `respond` receives a promise that resolves to `false` if admission fails or follows the result of `run` otherwise.

The session must be idle at admission. Pending input, lost ownership or an unavailable cache cancels the transaction. An unknown lifetime is allowed; a known elapsed lifetime is not. This path never retries with a standard summary or requests a native checkpoint. Ordinary manual compaction keeps both options. Pi owns the final save: another handler can delay or replace the result after this extension returns.

Cached generation and native acquisition share one portable result. If cached output is empty, truncated or requests tools, ordinary/manual compaction can use one standard fallback; any reported failed-attempt usage is included in the resulting checkpoint. When a cancelled attempt can still write to its session, the diagnostic records total reported `usage` and its `usageByPath` breakdown (cached, standard, native). The breakdown is part of the total, not an additional charge. Tools requested by a summarizer are never executed. Native replay requests contain opaque state, so their readable transcript alone does not qualify as a cached portable-summary snapshot.

## Coverage and replay

Native state covers **only the prefix summarized by Pi**, ending before `firstKeptEntryId`. It does not cover retained recent messages.

The extension captures a bounded logical request after Pi's payload hooks finish. Adapters can still optimize transport afterward—for example, Codex cached WebSockets can send a server-state delta—so this is not a claim of final HTTP/WebSocket byte identity. An exact serializer validator proves the covered prefix and a closed tool-exchange boundary. Native input comes from that captured request—not reconstructed persisted history. A recent capture may omit the latest assistant response if that response is retained rather than summarized. Native coverage depends on the current session, route, credentials and proven prefix, not the age of the request. Both snapshot types are limited to 8 MiB of context plus payload; cached-summary eligibility follows the observed cache lifetime when one is declared.

Replay replaces exactly one validated portable-summary contribution with the native output window. Retained and new messages, instructions, tools and other request fields remain from the actual request. No live suffix is rebuilt.

Request-only suffix additions, deletions, redactions and reordering can survive replay. Authentication must match the actual request; unmatched header/environment transformations disable native eligibility. Unmapped changes to the covered prefix or summary, payload-input rewrites, ambiguous summary matches, serializer drift and unsafe tool boundaries instead leave the portable request untouched. Codex top-level `instructions` and OpenAI/Azure input prompt items are handled separately.

## Safety and persistence

Version 3 stores the portable summary, native output, usage, route identity and validated prefix metadata in one compaction entry. Both generation requests contribute to usage accounting, including reported native usage when checkpoint validation fails. Raw credentials, complete auth headers and request snapshots are never persisted.

When switching models or providers, Pi carries the portable summary forward, not the old provider’s native state. The new route can acquire its own cache evidence after a successful request.

Native eligibility is deliberately **session-local and short-lived**. Restart, reload, SDK disposal, resume, fork, tree navigation, model changes, covered-history edits, and relevant prompt/tool/route changes revoke it. A credential refresh may conservatively revoke it too. Persisted native metadata alone is not authority to replay hidden content under a new runtime's privacy policy.

Dynamic privacy policies that can change what previously covered history is allowed to reveal are **not transparently supported**. A cooperating policy owner must emit `pi-provider-compaction:invalidate` before such a change; otherwise keep this extension disabled. Matching visible summary text cannot establish that hidden native state obeys a new policy.

Portable fallback means Pi's ordinary behavior, **not universal redaction protection**: Pi's built-in summarizer does not inherit request-time context/payload hooks.

Legacy v1/v2 whole-history checkpoints remain inspectable but are never reinterpreted as prefix-only state. Version 2 has a portable summary. Version 1's opaque placeholder does not; the extension warns rather than pretending that missing history is recoverable from the placeholder. Recover from earlier session history or begin a new session.

## Diagnose portable fallback

Committed compaction entries retain the selected path, total elapsed time, per-path durations (`elapsedMsByPath` for cached, standard and native attempts), reported usage, and estimated cost. Portable fallback appends a `pi-provider-compaction:diagnostic` session entry with a fixed reason. Cancelled attempts with reported usage retain that usage in the same diagnostic record; without a saved checkpoint, Pi's extension API cannot include it in compaction totals. Diagnostics stay out of model context and never include request content, credentials, or backend error text.

Capture rejection reasons distinguish unsupported payloads, stateful requests, size limits, and prepared input that differs from the bundled serializer. They describe the current request, not a rejection from an earlier capture.

These records describe attempts made while the extension was loaded; they cannot explain earlier compactions retroactively. A committed native checkpoint does not by itself prove that a later request replayed it.

## Generic compaction-model override

An explicit generic model takes precedence, matching `pi-compactor`:

1. `--compaction-model ...`;
2. trusted `.pi/compaction-policy.json`;
3. agent `compaction-policy.json`.

An empty `models` list is not an override. When `pi-compactor` is loaded, its effective selection takes precedence, including flags injected by an SDK host rather than passed on the command line. Without it, this extension still honors the CLI and file overrides above. Suppression diagnostics identify the policy source without exposing model selectors.

## Local development

```bash
bun install
bun run check
bun run build
pi --extension ./dist/index.ts
```

The manifest loads the built `dist/index.ts`, including a bundled stateless Responses serializer validator; source or host dependency changes require a rebuild. The `.ts` entry keeps Pi's host-module mapping active, avoiding duplicate Pi imports from local development dependencies. Older hosts can load the extension, but native coverage falls back to portable compaction when their wire serializer differs (for example, Pi 0.87.0 serializes whitespace-only tool results differently). `bun run check` rebuilds first and tests the artifact against Pi's actual host serializer, including function-call history replayed as grammar tools. Keep global installation disabled while testing. Publishing and global activation are separate approval steps.

Tests include real Pi 1.10.0 runner/adapter fixtures for all three protocols, repeated prefix compaction, transformed suffix preservation, unchanged fallback, grammar tools, strict defaults, tool IDs, images, prompt updates, cross-model thinking and mid-conversation effort changes. Set `PI_IDLE_COMPACTION_FIXTURE_PATH` to the `pi-idle-compaction` entrypoint to test idle cached summaries in both load orders. Set `PI_COMPACTOR_FIXTURE_PATH` to a `pi-compactor` entrypoint to check SDK flag precedence in both extension orders. Cached-summary fixtures also exercise built-in DeepSeek/Xiaomi dispatch, Anthropic Messages, late tool output, truncated-output fallback, cached-only cancellation and measured usage. Gemini and Vertex API-key routes are fixture-tested with the real adapters, including an OpenAI-to-Gemini model switch; authenticated backend cache hits and Vertex ADC are not live-qualified. The optional installed-fast-mode fixture (`PI_FAST_MODE_FIXTURE_PATH`) checks actual `pi-fast-mode` composition across `/reload`; it creates an isolated fast-mode configuration. `PI_PEAK_HOURS_FIXTURE_PATH` adds request-wide pricing checks in both extension orders, including warming, branch summaries, mixed-API dispatch and composition with `/fast`.

Authenticated cached-summary smoke tests use synthetic history, including a value beyond the ordinary tool-result excerpt, and check continuation:

```bash
bun run tests/cached-live-smoke.ts deepseek deepseek-flash
bun run tests/cached-live-smoke.ts openai-codex gpt-6.3-astra --repeat
```

They send four requests, plus a native-checkpoint request when eligible. `--repeat` adds four requests and uses larger synthetic prefixes to compare foreground, portable and native cache reads. These tests can incur API charges. A successful smoke is not a summary-quality guarantee.

Authenticated native-protocol smoke tests are separate and send three small requests:

```bash
bun run tests/live-smoke.ts openai-codex gpt-6.1-sol
```

Backend qualification with Pi 1.4.0 on 2026-10-22:

- **Codex `gpt-6.1-sol`:** prefix-only Remote V2 checkpoint/replay and the combined portable-summary/native-checkpoint flow passed exact-code continuation checks. The combined run reported no cache reads; selecting the cached path does not guarantee a cache hit.
- **DeepSeek Flash:** cached portable compaction retained a calibration value beyond the ordinary tool-result excerpt and the user's deployment constraint; continuation recalled both.
- **MiMo v2.6 Flash:** three bounded probes passed, with the exact calibration value present in each continuation request. Earlier probes also produced an intermittent malformed/wrong-answer continuation; successful reruns do not resolve that preservation uncertainty.
- **Direct OpenAI and Azure:** current authenticated backend qualification remains incomplete; real-adapter fixtures pass.

The `pi-fast-mode` 0.0.4 composition/reload fixture also passed against Pi 1.4.0. These checks do not establish transparent arbitrary-hook support or production readiness.

## Related extensions

- [pi-compactor](https://github.com/nijaru/pi-compactor): ordinary timing and continuation.
- `pi-idle-compaction`: idle cache scheduling.
- [pi-fast-mode](https://github.com/nijaru/pi-fast-mode): `/fast` and service-tier policy.
- [pi-usage](https://github.com/nijaru/pi-usage): read-only balances and quota reporting.

## License

MIT
