# @notrecode/models

Language-model access as operations on top of Effect AI (`effect/ai` `LanguageModel`, `Prompt`, `Response`, `Tool`, `Toolkit`). Providers are plugins; fallback chains, usage metering and the scripted test provider are contributions to the same two operations. Fallback attribution and micro-dollar costing come from the retired `poc/observability` spike, whose product replacement is [`plugins/usage`](../usage/README.md); this package keeps them in `src/models-plugin.ts` (fallback) and `src/provider.ts` (cost).

## What it provides

| Export                                                                                                                                                                                                                                                              | Kind                                      | What                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `modelsPlugin({ usage? })`                                                                                                                                                                                                                                          | plugin                                    | Defines `models.*`. Contributes `models/usage` (records every Finish through `usage.record`, on by default), `models/fallback` (only when `fallbacks` are configured), `models/retry` (on by default, `retry.retries: 0` turns it off) and the catalog fields on `models.list`. |
| `anthropicProvider()`, `openAiProvider()`, `deepseekProvider()`, `mistralProvider()`, `openRouterProvider()`                                                                                                                                                        | plugins (need `HttpClient`)               | `anthropic/*` (Messages API), `openai/*` (Responses API), `deepseek/*`, `mistral/*` and `openrouter/*` (chat completions through `@effect/ai-openai-compat`). Each takes an optional `catalog`.                                                                                 |
| `openAiCompatibleProvider({ id, baseUrl, catalog, reasoning? })`                                                                                                                                                                                                    | plugin factory                            | Any other OpenAI-compatible server (vLLM, llama.cpp, a gateway) under its own prefix.                                                                                                                                                                                           |
| `scriptedModels({ provider?, models?, price?, turns })`                                                                                                                                                                                                             | plugin                                    | Deterministic provider for tests and agent-loop tests. A real `LanguageModel.make` provider: same decoding, error mapping, usage and spans as the HTTP ones.                                                                                                                    |
| `defineProvider({ id, version, catalog, needsAccount, languageModel })`                                                                                                                                                                                             | plugin factory                            | The seam every provider above uses: you build an Effect AI `LanguageModel` for one call; prompt conversion, tool specs, part mapping, errors, cost and spans are shared.                                                                                                        |
| `modelsConfig(settings)`, `ModelsConfig`, `ModelsSettings`, `Account`, `retrySettings`                                                                                                                                                                              | layer, service, schemas                   | `{ accounts?, fallbacks?, prices?, reasoningEfforts?, attemptsPerModel?, catalog?, retry?, streamTimeouts? }`, checked against the schema when the layer builds.                                                                                                                |
| `streamTimeoutDefaults` (`stream-stall.ts`)                                                                                                                                                                                                                         | defaults                                  | Default stall bounds: 600000 ms to the first byte, 900000 ms between parts (the values opencode uses for DeepSeek), which fail a stalled model stream as a retryable `stalled` error. `models.streamTimeouts` overrides each, `0` turns that bound off.                         |
| `Secrets`, `envSecrets`                                                                                                                                                                                                                                             | service, layer, error                     | `resolve('secret:ALIAS') → Redacted`, and fail with the runtime's `SecretNotFound`. `envSecrets` reads `ALIAS` from the current `ConfigProvider` (the environment by default).                                                                                                  |
| `modelsInvoke`, `modelsList`, `modelsLimits`, `modelsCatalogRefresh`, `ModelRequest`, `ModelMessage`, `ToolSpec`, `ModelPart`, `Finish`, `TokenUsage`, `ModelError`, `ModelInfo`, `ModelLimits`, `Price`, `ModelId`, `ReasoningEffort`, `providerOf`, `modelNameOf` | contracts (`@notrecode/models/contracts`) | Effect Schema contracts; they cross processes through `invokeEncoded`/`streamEncoded`.                                                                                                                                                                                          |
| `ModelCatalog` (`ModelCatalog.fromModelsDev`), `CatalogRow`, `SnapshotRow`                                                                                                                                                                                          | catalog                                   | The model catalog: the bundled models.dev snapshot, overridden by what the last `models.catalog.refresh` stored.                                                                                                                                                                |

### Operations

1. `models.invoke` (stream, `matchKey` = provider prefix) `{ model: 'provider/name', system?, messages, tools?, reasoningEffort?: 'low'|'medium'|'high', maxOutputTokens?, cache?: { ttl?: '5m'|'1h', key? } }` → `TextDelta | ReasoningDelta | ToolCall | Finish`. `cache` is the caller's promise that `system` and `tools` are a stable prefix and `messages` only grow (decision 9). `models.reasoningEfforts` fills `reasoningEffort` per model id or provider when the request has none.
   1. Messages: `user` (text, plus optional `attachments`), `assistant` (`Text`, `Reasoning`, `ToolCall` parts), `tool` (`ToolResult` parts with JSON `result` and `isError`).
   2. User `attachments`: `File { mediaType, data: base64, name? }` or `Ref { uri, mediaType, name?, size? }`. A `File` image or PDF becomes an Effect AI file part for a vision model (catalog `vision`, or the provider's `vision` default for unlisted models: every Claude and GPT-5 model); for any other model it becomes a one-line description saying to switch to a vision model. Text files are inlined (50 000 characters max), other types described with a hint. A `Ref` is resolved before the call by the plugin owning its scheme (`@notrecode/artifacts` for `artifact:`); one still unresolved is described. Proven over HTTP for Anthropic and an OpenAI-compatible server in `plugins/artifacts/test/model-attachments.test.ts`; `scriptedModels({ vision, onPrompt })` exposes the prompt a provider would encode.
   3. Tools are `{ name, description?, parameters: <JSON Schema> }`, so the agent loop can offer any operation's input schema. Tool calls come back as `ToolCall` parts; the models plugin never runs them.
   4. `Finish { reason, model, provider, account, usage: { inputTokens, cachedTokens, outputTokens, reasoningTokens }, costMicros, measured }`. `model` is the one that answered, which differs from the request after a fallback.
   5. Fails with `ModelError { model, provider, reason, message, status?, retryAfterMillis? }`. `reason` ∈ `rate-limited | overloaded | server | network | auth | quota | invalid-request | content-policy | invalid-output | missing-account | unknown`; the first four are `retryable`, and `retryAfterMillis` is what the provider asked to wait when it said (a `RateLimitError` reason or a `retry-after` header on a 503/529). `message` always says what to do next.
2. `models.recommend` (query) `{}` → `{ recommended, choices, fallback, reason }`: the cheapest available model (input + output price, priced first), then the others, then the fallbacks (`scripted`, `offline`); with nothing available, `offline/default` (or `scripted/default` when loaded). What `notre setup` offers for `agent-loop.defaultModel`. `offlineModels()` registers `offline/default`, a free provider whose every answer says no model account is set up and how to add one (`scriptedModels({ repeat: true })`), so a first thread works before any account exists.
3. `models.list` (query) `{ provider?, read? }` → `[{ id, provider, available, price, vision?, contextWindow?, maxOutputTokens? }]`. `available` means an account is configured (always true for providers without accounts); `vision` means the model reads image attachments; `contextWindow` and `maxOutputTokens` come from the model catalog when it knows the model. Each provider lists the catalog kept by hand in its source until `read: true` asks an OpenAI-compatible server for its own `GET /models` list with the paying account's key (one request bounded at five seconds, chat models only, fresh for ten minutes); a server that fails or lists nothing keeps the kept catalog, and OpenRouter and OpenCode Go (`listModels: false`) never ask: an OpenCode Go key buys a plan, whose models the catalog lists (`plan: 'catalog'`) after its hand row (`plan: 'curated'`). A plain listing never reaches the network.
4. `models.account` (query, `matchKey` = provider) `{ provider, model, account? }` → `{ id, provider, apiKey: 'secret:ALIAS', baseUrl? } | null`: who pays for a call. Providers ask it per call. The default reads `models.accounts` (the pinned `account` id, else the first account for the provider); `@notrecode/ai-accounts` (`aiAccountsModelsPlugin`) contributes a stronger impl that selects among several keys and falls back on quota. `models.invoke` takes an optional `account` to pin one.
5. `models.limits` (query) `{ model }` → `{ contextWindow, maxOutputTokens } | null`: what the model catalog knows about one model id. `null` when neither the snapshot nor a refresh knows it; the agent loop falls back to `agent-loop.compaction.contextWindow` then.
6. `models.catalog.refresh` (mutation) `{}` → `{ models, skipped, fetchedAt, source }`: fetch `models.catalog.url` (models.dev JSON by default), keep every known provider's context window, maximum output and price, and return how many entries it read and skipped. **Admin-only** (it writes installation-wide rows and fetches the network): the local owner and `@admin` tokens, never a `@default` token or a paired device. With no SQLite database it keeps the rows in memory only (`source` says so).
7. `models.route.get` (query) / `models.route.set` (mutation) `{ target: Thread { thread } | Installation, route }` or `{ target, effort: default | low | medium | high }` → `{ model, account, effort } | null`: the route a thread runs on (`agent-loop.modelRoute` at thread scope), or what threads with no pick start on (the same key at installation scope); `route: null` unsets it, `effort` alone keeps the model and account in effect (none picked yet fails with a hint naming the picker). `models.fallbacks.get` / `models.fallbacks.set` `{ chains }` → the `models.fallbacks` chains, kept at installation scope (an empty list unsets them). All four go through `config.get` / `config.set` / `config.unset` by id, so models needs no config dependency; a refused write fails with `ModelSettingFailed { setting, message, hint }` naming the `notre config set` command.

### The model picker

The model seat (`src/ui/picker.ts`, `modelPicker` in `src/ui-metadata.ts`) is a `thread.composer.end` item (rank 200, DSH's "model · effort ⌄" beside Send): the chip, and the agent and model picker it opens above the composer card itself. The slot's params name the thread and the card (`threadId`, `anchor`); what the composer runs with comes from `composerSeat.shown` (`@notrecode/web-plugin/composer-route`), so a pick never mounts it again. `page.picker.open` and `page.overlays.dismiss` reach it through `composerSeat.requests`, and it reports its open picker through `composerSeat.open` (the page's `picker` overlay). It reads `agents.list`, `models.list` and `accounts.list` itself (through `web.serverInvoke` for a paired server's thread), writes through the four operations above, and tells the page what it kept with `page.picker.applied` (the agent, model, payer and effort) and `page.picker.newthreads` (Use for new threads). An empty picker offers the Settings section a plugin declares fixes it (`settingsFix` over the page's sections, live). `page.models.effort` (`modelsEffortCommand`) sets the focused thread's effort from the palette, MCP or an agent through `models.route.set`. Tests: `test/picker.effect.test.ts`, `test/picker-rows.test.ts`, `test/picker-visible-terms.test.ts`, `test/model-short-name.test.ts`.

### The model catalog, and what wins

`models.list` and `models.limits` read the catalog: the bundled `src/catalog-snapshot.ts` (generated, MIT, ~500 models from models.dev for the six providers this package ships), overridden row by row by whatever the last `models.catalog.refresh` stored in `models_catalog`. Both reads are lazy: the snapshot module loads on first use and the table is created on the first read or refresh, never at boot.

Precedence, highest first: `models.prices` for a model id, then the provider's hand-written catalog price, then the catalog's price; for the window, `agent-loop.compaction.contextWindows[model]`, then the catalog, then `agent-loop.compaction.contextWindow` (200 000). A provider's own catalog keeps its rows and prices; the catalog finalizer only fills what is missing.

Context windows and prices: [models.dev](https://models.dev) (MIT, snapshot via `node --run models:snapshot`). Refresh with `node --run models:snapshot` to regenerate the bundled file after models.dev changes.

### Mistral: API credit, not the subscription

`mistral/*` is Mistral's own platform (Chat Completions, `https://api.mistral.ai/v1` by default) on an API-key account, and it is a different lane from the Vibe & Studio subscription. The subscription belongs to the `vibe` CLI account `@notrecode/agent-runtimes` runs, and a Vibe login never pays for a call made here: this provider reads no Vibe credential, no ambient key and no subscription token, only a `secret:` reference on an account whose provider is `mistral`. Mistral's billing keeps the two apart as well — `accounts.quota` reports `api-credit` and `vibe-studio` as separate windows, and only API credit funds these calls.

```bash
# Add the account once (API-key kinds store only the reference, never the key):
notre accounts add --kind api --id mistral-api --provider mistral --secret secret:MISTRAL_API_KEY
# Then pick a model from this lane and run a turn on it:
notre models list --provider mistral
notre chat "what does this repository do?" --model mistral/mistral-large-latest
```

The preset offers `mistral-large-latest` (the default), `mistral-small-latest`, `ministral-14b-latest`, `ministral-8b-latest`, `ministral-3b-latest` and `codestral-latest`, with the published per-million rates and cached-input rates. Any other id the account's own `GET /v1/models` lists stays callable as `mistral/<id>` — its window and maximum output come from the bundled rows, and its price from `models.prices`; a rate nobody verified is never written as 0. `mistral-large-latest` and the other `-latest` names are the aliases that endpoint resolves; the wire id sent is exactly the name in the catalog. An account that names a `baseUrl` (a gateway in front of Mistral) is sent there instead.

### Retries

`models.retry` is on by default: 6 retries, 2 s base delay, `maxDelayMillis` 30 000. A `rate-limited`, `overloaded`, `server`, `network` or `stalled` failure waits `retryAfterMillis` when the provider said, else exponential backoff; a wait longer than `maxDelayMillis` fails at once (so a fallback chain still moves on), and a stream that already emitted a part is never replayed. Retries live inside the fallback chain, so each chain step retries before the next model runs. `retry: { retries: 0 }` restores one attempt per call. A stream that sends nothing for `streamTimeouts.firstByteMillis` (default 600 000) before its first part, or `streamTimeouts.idleMillis` (default 900 000) between parts, fails as `stalled`; `0` turns that bound off.

## Use

```ts
import { layer as kernelLayer } from '@notrecode/kernel/kernel'
import { memoryUsageStore, usagePlugin } from '@notrecode/usage'
import { anthropicProvider, deepseekProvider, envSecrets, modelsConfig, modelsInvoke, modelsPlugin } from '@notrecode/models'
import { Layer, Stream } from 'effect'
import { FetchHttpClient } from 'effect/http'

const plugins = [usagePlugin, modelsPlugin(), anthropicProvider(), deepseekProvider()]
const services = Layer.mergeAll(
  memoryUsageStore,
  envSecrets,
  FetchHttpClient.layer,
  modelsConfig({
    accounts: [
      { id: 'work', provider: 'anthropic', apiKey: 'secret:ANTHROPIC_API_KEY' },
      { id: 'cheap', provider: 'deepseek', apiKey: 'secret:DEEPSEEK_API_KEY' },
      { id: 'local', provider: 'ollama', apiKey: 'secret:OLLAMA', baseUrl: 'http://127.0.0.1:11434/v1', models: ['llama3.1:8b'] },
    ],
    fallbacks: [['anthropic/claude-sonnet-5-6', 'deepseek/deepseek-chat']],
  }),
)
const app = kernelLayer(plugins).pipe(Layer.provideMerge(services))

// Anywhere with the Kernel: kernel.stream(modelsInvoke, { model: 'anthropic/claude-sonnet-5-6', messages: [{ role: 'user', content: 'hi' }] })
```

A provider this package does not ship (Ollama, vLLM, a gateway) lists the `models` its accounts name as `<provider>/<name>` in `models.list`; every account naming that provider adds to the same list, and a known provider ignores `models` and keeps its own catalog.

Tests and agent-loop tests use the scripted provider:

```ts
scriptedModels({
  turns: [
    { reasoning: ['plan'], text: ['Reading.'], toolCalls: [{ name: 'read', params: { path: 'README.md' } }], usage: { inputTokens: 120, outputTokens: 8 } },
    request => ({ text: [`got ${JSON.stringify(request.messages.at(-1))}`] }),
    { fail: 'rate-limited' },
  ],
})
```

Smoke test against a real provider (opt-in, never run by `pnpm test`): `ANTHROPIC_API_KEY=… node plugins/models/smoke.ts`, or `SMOKE_MODEL=deepseek/deepseek-chat DEEPSEEK_API_KEY=… node plugins/models/smoke.ts`. Without a key it prints which variables to set and exits.

## Design decisions

1. **One streaming operation, providers keyed by `matchKey`.** `models.invoke`'s `matchKey` is the model id's provider prefix; each provider contributes its `impl` with `match.keys: [prefix]`, so adding a provider never conflicts with another and `explain` shows which one serves a model. `models.list` has an empty base `impl`; each provider appends its catalog with a `finalize`.
2. **Fallback is an `around` in band `resilience`, run by `Stream.withExecutionPlan`.** One plan step per model in the chain (`attempts: attemptsPerModel`, `while: retryable`). The first model goes through `next`; later models re-enter the kernel (`kernel.stream(modelsInvoke, { …, model })`) because a plan's impl is fixed by the original match key. Re-entering also re-runs guards (budgets) and metering for the alternate. A context reference stops a nested call from expanding its own chain. `preventFallbackOnPartialStream` is set: once a model has streamed parts, its failure surfaces instead of mixing two answers. The `models fallback` span records `fallback.from`, `fallback.reason`, `model.provider` and the final `model.id` (the attribution carried from the retired observability spike).
3. **Metering is an `around` in band `innermost`**, so it covers every attempt and every provider, including third-party ones: each `Finish` becomes one `usage.record` (`measured: true` when the provider reported tokens). If recording fails, the call still succeeds and a warning is logged, because the tokens are already spent.
4. **Cost is computed where the price is known.** Providers carry default prices (micro-dollars per million tokens, with a cached-input rate); `models.prices` overrides them per model id. Providers that report no usage get a 4-characters-per-token estimate with `measured: false`, which `usage.report` counts as `estimatedCalls`.
5. **Tools cross as JSON Schema** (`Tool.dynamic` with raw JSON Schema) and resolution is disabled (`disableToolCallResolution`): the loop that owns the tools runs them as operations, with their own guards and approvals. A call to a tool the request did not offer fails with `invalid-output`.
6. **Credentials stay references until the call.** Accounts hold `secret:ALIAS`; the schema rejects anything else at startup. The provider resolves the reference through `Secrets` per call and holds it only as `Redacted`. Error messages are built from the provider's description with every resolved secret replaced by `<redacted>`, and spans carry identities (model, provider, account id) and counts only. A value that is not a reference is never echoed. Tested against a real HTTP server that echoes the key in its error body: the key appears in neither the `ModelError`, the encoded wire error, nor any span.
7. **The scripted provider is a provider, not a mock.** It builds its `LanguageModel` with `LanguageModel.make` and emits encoded stream parts, so decoding, tool validation, error classification, usage, cost and spans run the same code as Anthropic or DeepSeek. Turns may be functions of the request, so a script can answer the tool results it receives.
8. **No mandatory cost on the fast path.** Without fallbacks the fallback contribution is not registered; `modelsPlugin({ usage: false })` drops metering, and the plan is then the provider impl alone.
9. **Prompt caching is asked for, not assumed.** A request with `cache` gets provider-specific treatment through the provider spec's `preparePrompt` hook: Anthropic marks the system prompt and the last message with `cache_control` (`{ type: 'ephemeral', ttl? }`; Anthropic caches tools then system then messages, so the first breakpoint covers tools + system and the second the conversation; two of the four allowed, one TTL so the longer-before-shorter rule holds). OpenAI's Responses API gets `prompt_cache_key: cache.key` (its caching is automatic; the key routes one thread to one cache). OpenAI-compatible servers (DeepSeek) cache stable prefixes on their own and get nothing extra. Cache reads come back as `Finish.usage.cachedTokens` (Anthropic `cache_read_input_tokens`, OpenAI and compatible `cached_tokens`) and are priced at `cachedInputPerMillion`. Proven against a local Messages API stub (`test/anthropic-cache.test.ts`, fails without the hook); the live caches are verification debt CX1–CX2.

## Open

1. `Secrets`/`envSecrets` live here until `packages/runtime` owns secret references; move them there and keep this package as a consumer.
2. One account per provider: the first configured account for the prefix is used. No per-request, per-participant or per-thread account choice, and no key rotation.
3. `models.retry` covers the same model; a fallback chain step's wait follows the provider's own retry-after, not a shared budget across the chain.
4. Default prices are hand-maintained snapshots; a price feed or `models.prices` in the user profile should replace them.
5. Anthropic `reasoningEffort` maps to `thinking` budgets (2k/8k/24k tokens); the newer `output_config.effort` is not used. DeepSeek ignores `reasoningEffort` (the model decides). Anthropic tool definitions carry no breakpoint of their own (the system breakpoint covers them); a cache write costs 1.25× (2× for `1h`) and is not reported apart from `inputTokens`.
6. Only text, reasoning and tool-call parts cross the contract. Images/files in prompts, provider-executed tools, citations and response metadata are dropped.
7. A model's partial output followed by a failure is not retried; the caller (agent loop) decides whether to retry the turn.
8. `models.list` does not deduplicate ids two providers both list.
9. A `scriptedModels(...)` value keeps its turn counter, so reusing one plugin value across kernels shares the script; create one per test.
10. Provider wiring is covered by a local HTTP server speaking each protocol (Anthropic errors, chat-completions streaming); the real-provider smoke is `pnpm run verify:periodic --only 'models/*'` (`DEEPSEEK_API_KEY` / `ANTHROPIC_API_KEY`), never part of `pnpm test` ([plans/17-verification-debt.md](../../plans/17-verification-debt.md) M1, M2).

## Kernel wish

An `around` cannot send a call to the impl selected by a different match key: its `next` is bound to the plan of the original input. Fallback therefore re-enters the kernel, which works (and re-runs guards, which is right) but costs a second plan lookup and shows up as a nested `models.invoke` in traces. A kernel helper such as `next.redispatch(input)` (re-plan for the new input, same invocation) would make cross-key fallbacks explicit in `explain`.
