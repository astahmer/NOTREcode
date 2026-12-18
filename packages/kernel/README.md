# @notrecode/kernel

The composition runtime everything else is built on. It knows operations, contributions and generations — not agents, threads, models or storage. An application with no plugins is just this kernel; every capability is added through the same public API ([plan 02](../../plans/02-kernel-plugins.md)).

An **operation** is a typed contract (`id`, kind, Effect Schema input/output/error). A **contribution** extends one of its six phases. A **plan** is the compiled pipeline for one operation in one invocation; a **generation** is an immutable snapshot of loaded plugins, operations, contributions and plans. Plans are cached by generation and invocation key, so an operation nobody extends compiles to its implementation and a scoped or matched one resolves once per key (keyed plans live in a bounded LRU).

## Entry points

There is no root entry: every module is its own subpath in `package.json` (`@notrecode/kernel/operation` for `defineOperation`, `/plugin` for `definePlugin`, `/contribution` for `contribute`, `/errors`, `/kernel-service`, … one per `src/*.ts`), for first-party code and plugin authors alike, so a consumer loads only what it imports. The plugin host provides each subpath to plugin files (`packages/runtime/src/plugin-api-modules.ts`), `notrecode/no-barrel` keeps a forwarding module from coming back, and composition guard G15 counts the unit test files each module reaches. `node tooling/codemods/kernel-subpaths.ts --write` rewrites a root import a rebased change still carries.

## What it provides

| Area              | Exports                                                                                                                                                                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contracts         | `defineOperation`, `OperationDef`, `AnyOperation`, `Kind`, `UnaryKind`, `StreamKind`, `isUnaryOperation`, `isStreamingOperation`                                                                                                              |
| Plugins           | `definePlugin`, `Plugin`, `contribute`, `contributeEach`, `Contribution`, `EachContribution`, `bands`, `Band`, `strengths`, `Strength`, `Phase`, `Match`, `Verdict`, `ObserveEvent`                                                           |
| Runtime           | `makeKernel`, `layer`, `Kernel`, `KernelShape`, `invoke`, `GenerationInfo`, `ReloadOptions`                                                                                                                                                   |
| Errors            | `ResolutionError` (+ `resolutionErrorKinds`, `ResolutionErrorKind`, `resolutionError`), `GenerationRejected`, `InvalidInput`, `OperationDenied`, `ApprovalRequired`, `PlanDrift`, `OperationFailed`, `WireError`, `InvokeError`, `errorHints` |
| Pins              | `Pin`, `PinRef`, `CurrentPin`                                                                                                                                                                                                                 |
| Invocation        | `Invocation`, `Participant`, `ParticipantKind`, `ScopeChain`, `ScopeLevel`, `ScopeRef`, `ScopeModel`, `CurrentInvocation`, `withInvocation`, `localParticipant`                                                                               |
| Vocabulary (data) | `coreScopeModel`, `scopeLevels`, `participantKinds`, `CoreScopeLevel`, `CoreParticipantKind` (also `@notrecode/kernel/vocabulary`, re-exported by `@notrecode/runtime`)                                                                       |
| Explain/decisions | `explain` and `planCache` (on the service), `PlanExplanation`, `PlanStep`, `PlanCacheStats`, `PlanCache`, `PlanCachePolicy`, `makePlanCache`, `DecisionLog`, `DecisionLogShape`, `makeDecisionRing`, `Decision`                               |
| Approvals         | `CurrentApproval`, `withApproval`, `ApprovalGrant`, `ApprovedCall`, `ApprovalIssuerShape`, `claimApprovalIssuer`, `makeApprovalIssuer`                                                                                                        |
| Arrangements      | `arrangeContributions`, `ArrangementSpec`, `ContributionRef`, `Rearrangement` (see [Arrangements](#arrangements))                                                                                                                             |

## Operations

`defineOperation({ id, kind, input, output, error?, version?, description?, matchKey?, onGenerationChange?, resume? })`. `kind` is `query` / `mutation` (unary) or `stream` / `subscription` (streaming). Inputs and outputs are Effect Schemas; an operation's own error is a third Schema, so a typed failure survives the encoded boundary.

- `version` identifies the contract and its default behavior; it is part of the identity a durable run pins. Bump it when either changes.
- `matchKey(input)` is a static dispatch key (a tool name, a provider prefix). Contributions can `match.keys` on it; no predicate is evaluated.
- `onGenerationChange: 'keep' | 'restart'` decides what a subscription does when a new generation lands.
- `resume: { cursor, from }` is the resume contract: `cursor(output)` reads an element's position and `from(input, cursor)` builds the input that continues after it.

```ts
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'

const threadsList = defineOperation({
  id: 'threads.list',
  kind: 'query',
  input: Schema.Struct({ project: Schema.String }),
  output: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
})

const coreThreads = definePlugin({
  id: 'core-threads',
  version: '1.0.0',
  operations: [threadsList],
  setup: Effect.succeed([
    contribute(threadsList).impl({
      name: 'local',
      strength: 'default',
      run: input => Effect.succeed([{ id: 't1', title: `first ${input.project}` }]),
    }),
  ]),
})

const program = Effect.gen(function* () {
  const kernel = yield* makeKernel([coreThreads])
  const threads = yield* kernel.invoke(threadsList, { project: 'p1' })
  const plan = yield* kernel.explain(threadsList)
  return { threads, direct: plan.direct, steps: plan.steps.map(step => step.contribution) }
})

// program needs a Scope: Effect.scoped(program)
```

`plan.direct` is `true` when the plan is the implementation itself, with no wrapper ([test/operations.test.ts](test/operations.test.ts) "an operation nobody extends compiles to its implementation").

## Phases

A plugin's `setup` returns contributions; each binds one phase of one operation. `contribute(op).<phase>({ name, scope?, match?, band?, before?, after?, …hook })`; the kernel prefixes `name` with the plugin id, so contribution ids are `pluginId/name`.

| Phase      | Hook                            | What it can do                                                                                                                                                                                                                          | Ordering / combination                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `admit`    | `guard(input) → Verdict`        | Refuse (`Deny`), ask a human (`Ask`) or defer; side-effect free                                                                                                                                                                         | Unordered. Verdicts combine as `Deny > Ask > Defer > Allow`; non-allow verdicts go to `DecisionLog`. Re-runs after `prepare` changes the input.                                                                                                                                                                                                                                                                 |
| `prepare`  | `map(input) → input`            | Normalize or expand input before the implementation                                                                                                                                                                                     | Ordered. A mapped input that no longer matches the operation Schema fails with `InvalidInput` (named by contribution).                                                                                                                                                                                                                                                                                          |
| `around`   | `wrap(next) → next`             | Retry, timeout, cache, tracing-style decoration; sees the rest of the pipeline                                                                                                                                                          | Ordered. `next` calls the next wrapper, then the implementation.                                                                                                                                                                                                                                                                                                                                                |
| `impl`     | `run(input, previous) → output` | The behavior itself                                                                                                                                                                                                                     | Strength → specificity → `overrides`; a remaining tie is `ImplConflict`, never last-wins. `previous` is the next candidate, so a replacement can delegate.                                                                                                                                                                                                                                                      |
| `finalize` | `map(output, input) → output`   | Transform the result (redaction, sorting, formatting); may be async                                                                                                                                                                     | Ordered, then applied in reverse (innermost first). Per element for streams.                                                                                                                                                                                                                                                                                                                                    |
| `observe`  | `tap(event) → void`             | Log, meter, notify; unary calls emit `Started`, then `Succeeded` or `Failed`; streams emit `Started`, one `Element` per element, then `Completed { elements }` or `Failed`; a refusing guard emits `Denied` or `Asked` (`reason`, `by`) | Unordered, `forkDetach`ed, never changes the result. Each observer is isolated: one that fails or dies goes to `KernelOptions.onObserverFailure` (default: a log warning; the runtime sends it to `health.report`) and the others still run. An `observe` still running when the caller returns may be cut (no host `waitUntil`-style seam yet). A consumer that stops a stream early still yields `Completed`. |

`contributeEach({ select, build })` applies one contribution to every operation `select` accepts; it is expanded when a generation is built, so it also covers operations from other plugins. `GenerationInfo.plugins[].hash` fingerprints each plugin's operations (id, version, kind) and direct contributions (operation, phase, name), without the expanded `contributeEach` ones, which vary with the other plugins loaded; run records store it ([runs](../../plugins/runs/README.md#replay-and-run-records)).

The `previous` argument is how replacement composition stays open: the winner receives a runner for the shadowed implementation. This is the test's "a third-party plugin replaces a first-party default" case: the winner sorts, `previous` is the core storage implementation, and `explain` reports `winner`, `previous` and a `shadowed` entry with `lostBecause: 'strength default < normal'` ([test/operations.test.ts](test/operations.test.ts)).

## Bands and ordering

`bands = ['outermost', 'policy', 'caching', 'resilience', 'default', 'transport', 'innermost']`. Every ordered phase (`prepare`, `around`, `finalize`) sorts by band first, then by `before`/`after` constraints (Kahn topological sort), then by scope authority and contribution id as the tie-break. Load order never decides.

- Constraints name contribution ids (`before: ['p2/cache']`). A constraint whose target is not in the same operation is a `DanglingConstraint` at generation build; a cycle, or a `before` edge that points outside its band, is a `Cycle` error.
- `placedBy` in the explanation records why a step sits where it does (`band:default`, `after:p2/cache`, `tie:authority,id`).
- A rejected generation keeps the current one serving: an initial generation with resolution errors fails `makeKernel` with `GenerationRejected`; `reload` fails and leaves `generation` untouched.

The ordering test loads the same plugins in opposite orders and asserts the same trace (`audit`, `retry`, `cache`, `notify`) and the same `placedBy`.

## Strengths, overrides and conflict

An `impl` declares `strength: 'default' | 'normal' | 'force'` (omitted means `normal`) and optionally `overrides: ['plugin/contribution']`.

1. Highest strength wins.
2. Then the most specific scope: the deepest level of the scope model (core vocabulary: `thread` > `project` > `user` > `org` > `installation`).
3. Then an explicit `overrides` edge.
4. A remaining tie at the same scope and strength is a `ResolutionError` (`ImplConflict`) naming both candidates; a generation that introduces one is rejected, and the previous generation stays live.

`force` below the scope model's `forceFloor` is rejected (`ForceBelowFloor`; the core vocabulary sets it to `org`): force is an installation/org policy, not a per-project convenience. Its earlier name `ForceBelowOrg` is still decoded from wire errors of older peers and mapped to `ForceBelowFloor` (`test/observability.test.ts`). Two replacements in the same slot must `overrides` one another or move to different scopes.

## Scopes and participants

An invoker carries an `Invocation`: `{ participant, scope, correlationId }`. The default is a local human (`localParticipant`, empty scope, `'local'` correlation id).

The kernel knows no level or kind names. Its composition root registers a **scope model**, `makeKernel(plugins, { scopes: { levels, forceFloor? } })`: level names in authority order (most authoritative first), and the least authoritative level `force` may use. Participant kinds are opaque strings that only guards and `match.participant` compare. notrecode's names are data in [src/vocabulary.ts](src/vocabulary.ts) (`coreScopeModel`: `installation > org > user > project > thread`, force down to `org`; `participantKinds`); the runtime registers them explicitly and re-exports them, and a kernel built without `scopes` falls back to them. The same module fills two type registries (`ScopeLevelRegistry`, `ParticipantKindRegistry`) by declaration merging, so `ScopeLevel` and `ParticipantKind` still type-check as those literal unions at call sites while the dispatcher only sees ranks ([test/scope-model.test.ts](test/scope-model.test.ts): a reversed model makes `project` beat `thread`, an unregistered level is `UnknownScope`, a lowered floor admits `force` at `project`).

- `scope` is a chain of ids per level. A contribution with `scope: { level: 'project', id: 'p1' }` applies only when `invocation.scope.project === 'p1'`; unscoped contributions sit at the first (root) level. A level the model does not register is rejected at generation build (`UnknownScope`).
- Specificity is the reverse of the registered order for choosing among normal candidates; authority (the registered order) is used for `force` and as an ordering tie-break.
- `match.participant` accepts a `ParticipantKind` or `{ id }`. Agents are **participants, not scopes**: a contribution targets `agent:reviewer` by id, the same way it targets a tool name, and the scope chain stays human/project/thread.
- `withInvocation` sets the invocation for a call. Scoped plans are keyed by the registered levels of the scope chain, participant and `matchKey`, so thousands of threads share the small set of invariant plans.

The scope test shows the same operation returning the install default, the project implementation and the thread implementation as the chain gets deeper, and the reviewer-only finalize applying only to that participant.

## Generations and reload

`makeKernel(plugins)` builds generation 1 and returns `KernelShape`; `layer(plugins)` turns the same into a Layer. Services the plugins require are captured once from the effect context (`makeKernel` needs `Scope.Scope | ServicesOf<P>`); a reload receives that same service context.

`reload(nextPlugins, { strict? })` is make-before-break and atomic:

1. It runs every `plugin.setup` in its own fresh `Scope`, with the kernel's services.
2. It validates the whole generation: duplicate operation ids, contributions to unknown operations, missing implementations (diagnostic), dangling constraints, ordering cycles, `force` below org, impl conflicts.
3. If validation fails, the new generation is closed and `reload` fails with `GenerationRejected`; the current generation keeps serving.
4. A plugin whose setup fails is **excluded with a diagnostic** and the rest commits. With `strict: true` the whole generation is rejected instead (`SetupFailed`), still keeping the current one.
5. Otherwise the reference swaps, in-flight calls finish on the generation they started with, and the old generation closes once drained (or once its last pin is released).

`generation` returns `GenerationInfo`: `id`, content `identity`, loaded `plugins` (`id@version`), `changes` (`added` / `removed` / `changed` relative to the previous generation), and `diagnostics`. `generations` is a stream of the same info.

**Identity** is a 64-bit content address (two FNV-1a passes) over the sorted `pluginId@version` of every plugin that defines operations or non-guard/non-observer behavior, then `|`, then every sorted `operationId@version`.

| In the identity                                                                              | Why                                                                                                |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `pluginId@version` of a plugin that defines an operation                                     | its contracts (Schemas, `matchKey`, `resume`) shape what a pinned call decodes and how it is keyed |
| `pluginId@version` of a plugin with a `prepare`, `around`, `impl` or `finalize` contribution | these decide what a pinned call does and returns                                                   |
| `operationId@version` of every operation                                                     | the contract and its default behavior; bump it when either changes                                 |

| Not in the identity                                        | Why                                                                                                                                |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| guard-only (`admit`) and observer-only (`observe`) plugins | guards always come from the current generation and observers never change a result, so adding a policy must not strand pinned runs |
| load order, generation id, process                         | identity must be equal across processes and orders, so a stored pin resumes after a restart                                        |
| plugin configuration, services, the code itself            | the kernel cannot see them; a loader expresses them through `version`                                                              |
| the scope model, approval issuers and plan cache policy    | composition-root settings: they are fixed per kernel, not per generation                                                           |

Consequences:

- The same plugins give the same identity in a fresh process, in any order — that is what lets a stored pin resume.
- Adding, removing or bumping a behavioral plugin or an operation version changes the identity.
- Adding or removing a guard-only or observer-only plugin does **not** change it ([test/boundary.test.ts](test/boundary.test.ts) "pin identity scope").
- The identity trusts declared versions. A loader that reloads changed code, or a plugin whose behavior depends on config, must change `plugin.version` (a content hash of code and config works; [`packages/plugin-host`](../plugin-host/README.md) hashes files); otherwise a pin resumes on different code under the same identity.
- 64-bit FNV is a content address for telling plugin sets apart, not a cryptographic digest and not proof of identical code.

A file-based loader (discovery, content hashing, probation, revert) is [`packages/plugin-host`](../plugin-host/README.md), not the kernel.

`refresh({ strict? })` rebuilds the current generation from the **same plugin objects**, with the same make-before-break rules. It is for a plugin whose `operations` or `version` are getters over state it learned at runtime (the tools a remote MCP server lists): the getters are read after setup, so a refresh publishes what the plugin learned since. Reloads and refreshes are serialized, so a refresh never swaps in a set that misses a concurrent reload's plugins ([test/refresh.test.ts](test/refresh.test.ts)).

`KernelHandle` is provided to every plugin setup: `ready` resolves once that setup's generation is published, for fibers a setup forks (a notification watcher that calls `refresh`); `current` returns the live kernel even during a reload, or fails with `KernelNotReady` and a hint while generation 1 is still building. Contributions keep getting `Kernel` at call time.

## Pins, `PlanDrift` and `CurrentPin`

A durable run pins the behavior it started with. `kernel.pin` returns `Pin` (`identity`, `plugins`, `generation`, and a `release` effect). Pass it as `invoke(..., { pin })` / `stream(..., { pin })`, or let it ride in `CurrentPin`: nested calls of a pinned call inherit it automatically, so a whole durable step stays on one behavior.

- A pin is served by the current generation when its identity matches, otherwise by the newest retained generation with that identity. Retained generations stay spread across reloads because they are pinned or still draining.
- When no retained generation has the identity, the call fails with `PlanDrift { expected, actual, added, removed }` instead of silently running current behavior. Resuming on other behavior is the caller's choice: re-pin.
- **Guards still come from the current generation** while behavior comes from the pinned one, so a new `admit` contribution reaches in-flight runs. The test "a pinned durable run keeps its behavior but guards come from the current generation" covers both halves.
- A stored pin survives a process restart if the same plugins load: `{ identity, plugins }` is plain JSON ([test/boundary.test.ts](test/boundary.test.ts) "a stored pin resumes in a new process").
- An encoded call with a pin (explicit or ambient `CurrentPin`) decodes its input with the contract of the generation serving the pin, so a run's stored input still decodes after a reload changed the operation's Schema ([test/boundary.test.ts](test/boundary.test.ts) "a pinned run's stored input still decodes").
- Call `release` once per pin; it decrements the generation's pin count and lets a fully drained generation close.

The runs plugin persists pins and compares them on resume; it owns `rePin` and the run-level drift report ([plugins/runs](../../plugins/runs/README.md)).

## Encoded boundary and `WireError`

Transports (CLI JSON, HTTP, WebSocket, MCP, peers) never import an operation's types. They call by id:

- `invokeEncoded(operationId, input, options?)` finds the operation in the current generation (or, with a pin, in the generation serving it), checks it is unary, decodes `input` with its JSON codec, calls the plan, and encodes the output with the same codec. `Date`, `Option`, `bigint` and friends cross as their JSON forms.
- `streamEncoded(operationId, input, options?)` is the streaming twin; a unary operation is a `ResolutionError` telling the caller to use the other one.
- `WireError` is the one Schema every encoded call can fail with: kernel errors (`OperationDenied`, `ApprovalRequired`, `ResolutionError`, `InvalidInput`, `PlanDrift`) cross as themselves; an operation's own typed error is encoded with its error Schema and wrapped in `OperationFailed { operationId, error }`. A transport decodes exactly this union ([packages/transport](../transport/README.md)).

The JSON codec and wire mapping live in [src/boundary.ts](src/boundary.ts) (`EncodedBoundary`), and recovery text in [src/hints.ts](src/hints.ts); dispatch (`invoke`/`stream`) never encodes. Every kernel error has an optional `hint`, the recovery path, filled at each construction site (`errorHints`, `resolutionError` per kind: "add `overrides`…", "enable the plugin that defines…", "run operations.explain…"). The text names notrecode operations (`runs.approve`, `tools.list`, …) as suggestions only; the kernel does not call or require them. `OperationFailed.hint` repeats the operation error's own `hint` when it has one. The field is optional so a peer built before it still decodes; the SDK's `errorHint` and the CLI renderer print it.

Tested in [test/boundary.test.ts](test/boundary.test.ts): dates arrive as ISO strings, an unknown id is a `ResolutionError`, `{ id: 42 }` is `InvalidInput`, a `Deny` guard is `OperationDenied`, and a typed `NotFound` arrives as `OperationFailed` with its encoded body.

## Resume contracts

A subscription declares `onGenerationChange: 'restart'` and, when it can resume, `resume: { cursor, from }`. On a generation change the kernel interrupts the old stream and resubscribes with `resume.from(input, lastCursor)` instead of replaying from the original input; a stream that ends on its own still completes (a finite log follow is not turned into an infinite restart). The transport uses the same contract for reconnects: it calls `cursor` on each element and resumes with `from` — see [packages/transport](../transport/README.md) "Resume contract".

Without `resume`, a restarted subscription starts from its original input. The kernel does not deduplicate for you; the consumer does (the web client upserts by message id).

[test/boundary.test.ts](test/boundary.test.ts) "resumable subscriptions" asserts `1:v1, 2:v1, 3:v1, 4:v2, 5:v2, 6:v2` across a reload; "finite restart subscriptions" asserts a bounded stream still ends.

## Approval grants

`admit` guards can return `Verdict.ask(reason)`. The kernel then fails the call with `ApprovalRequired { operationId, reason, by }`; `Deny` verdicts always win over `Ask`.

A human's answer is an `ApprovalGrant { operationId, input, by }` provided with `withApproval(grant)`, where `input` is `JSON.stringify` of the decoded input. **Only a grant the kernel's issuer minted counts.** The issuer remembers every grant object it issued (a `WeakSet`), so a grant built by hand, spread into a copy, parsed back from JSON or minted by another issuer is ignored and the `Ask` stands ([test/approval.test.ts](test/approval.test.ts)).

Who can mint:

- `makeKernel(plugins, { approvalIssuers: ['agent-loop', …] })` names the plugin ids whose **setup** may call `claimApprovalIssuer`. Each such setup can claim the issuer once, only while it runs; a fiber the setup forked, a contribution at call time, another plugin and the caller all get `None`. An id loaded twice in one generation gets it in neither copy (with a diagnostic), so claiming a trusted id does not work. Default: no issuers, so no grant is honored.
- `approvalIssuer: makeApprovalIssuer()` lets the composition root keep one issuer for itself, for a transport it runs that is not a plugin. It must not hand it to plugins.
- The runtime trusts `agent-loop` (re-runs an approved tool call), `codemode` (resumes an approved program's pending call, after checking the program's own grant with `approverOf`) and `mcp` (re-runs an elicited approval) ([`approvalIssuers`](../runtime/src/vocabulary.ts)).

While a genuine grant is in context:

- an `Ask` on the same operation with the exact same input is admitted; a different input is not covered;
- the call keeps its own participant (the agent), rather than re-running as the approver;
- the admission is recorded in `DecisionLog` as an `Allow` decision with `approvedBy`, and the guard's own `Ask` was recorded before.

Limits: a grant is a capability object, so whoever holds it can reuse it for that same operation and input until it is dropped; nested calls of the approved call see it too. Issuers scope it to one call (`withApproval` around that call only). Grants do not survive a process: a resumed run re-issues one after its stored approval. Approval storage, parking and resume across processes belong to `plugins/runs` (`runs.approve` / `runs.reject`). Test: [test/boundary.test.ts](test/boundary.test.ts) "approval grants" — a grant for `{ title: 'ok' }` does not admit `{ title: 'other' }`, and a `Deny` still wins when a grant exists.

## Arrangements

A composition changes other plugins' contributions as data: disable one, move it (`band`, `before`, `after`), change an implementation's `strength` or `overrides`, re-scope it. The kernel applies it, so validation, `explain` and pins see it; a plugin decides it, and only a plugin the composition root trusts:

- `makeKernel(plugins, { arrangers: ['compositions'] })` names the plugin ids whose **setup** may call `arrangeContributions({ identity, rearrange })`; it returns `true` there and `false` everywhere else (another plugin, a forked fiber, call time). An id loaded twice gets it in neither copy, with a diagnostic. Default: no arrangers.
- The kernel applies the offered arrangements (in plugin id order) after every setup ran, to what the plugins registered, including `contributeEach` expansions. `rearrange({ id, pluginId, operationId, phase })` returns `undefined` (unchanged) or a `Rearrangement` with `by` (provenance) and the fields to change; fields that do not apply to the phase are ignored; `disabled: reason` drops the contribution.
- The result is validated like any generation: a cycle, a dangling constraint or an impl conflict rejects it and the previous generation keeps serving.
- `explain` prefixes a rearranged step's `placedBy` with `arranged:<by>` and lists a disabled one in `skipped` (`disabled by <by>: <reason>`).
- `explain(op, invocation?, input?, { arrangement })` previews the plan with another arrangement replacing the current one, compiled from the raw registrations and validated, without swapping or caching; a composition reviewer compares it to `explain(op)`.
- The arrangements' `identity` strings join the pin identity (`|` + `pluginId:identity`), so a pinned run never resumes on a different arrangement; with no arrangement the identity is unchanged.

Tested in [test/arrangement.test.ts](test/arrangement.test.ts): reorder and disable with `refresh`, the identity change, an untrusted plugin refused, a cycle rejected while the previous generation serves, a preview that swaps nothing and reports a dangling constraint, a promoted implementation.

## `DecisionLog` and `explain`

`DecisionLog` is a `Context.Reference` with a sink (`{ record(decision), recent?() }`); the default is a process-wide ring of the last 256 decisions (`makeDecisionRing`), so a denial is inspectable without a plugin (`Context.get(Context.empty(), DecisionLog).recent?.()`); the observability plugin provides a durable sink. The kernel records every non-allow guard verdict (and the `Allow` produced by an approval grant) with the contribution id, verdict, operation id and correlation id. A caller can provide its own sink for one call; calls made outside the runtime's fiber still reach the sink the kernel was built with, when there is one.

`explain(operation, invocation?, input?)` returns a `PlanExplanation` for the plan that input would run (input resolves `matchKey`):

- `operationId`, `generation`, `planHash`, `direct`;
- `steps`: ordered `{ contribution, plugin, phase, scope, band?, placedBy }`;
- `impl`: `winner`, optional `previous`, and `shadowed` (`{ contribution, lostBecause }`) — strength, specificity or an override;
- `skipped`: contributions that did not apply, with the reason (`scope project:p1 not in chain`, `match key bash not in [curl]`, `participant kind agent`, …).

The plan cache is per generation: invariant plans (no scope, no match) resolve once and are reused by every invocation; scoped/matched plans are keyed by the full invocation key (scope chain, participant, match key) in an LRU of `planCacheCapacity` entries (`makeKernel(plugins, { planCacheCapacity })`, default 1024). `planCachePolicy` replaces the eviction policy only: it is called once per generation with the capacity and must stay within it, and the kernel still builds every key, so a policy cannot mix plans across generations, pinned guard generations or invocations ([test/scope-model.test.ts](test/scope-model.test.ts) "plan cache policy seam"). `kernel.planCache` reports `{ size, capacity, evictions }` for the current generation. `planHash` identifies the contribution list in that generation.

## Using it

- **Replace and delegate:** `previous` is the next implementation down the strength/specificity chain; `explain` reports it.
- **Decorate:** `around` for retries/timeouts/caching, `finalize` for output transforms, `observe` for telemetry. A workflow is an `around` or an implementation that re-enters `Kernel.invoke` — the test "workflows are operations composed from operations through the Kernel service" runs `tools.execute` inside a `threads.create` plan.
- **Services:** a plugin's `setup` can require services (a `FileSystem`, a `SqlClient`, …); `makeKernel` infers the union and the entry point provides it once. A reloaded plugin asking for a service the kernel was not given fails setup and is excluded with a diagnostic (or rejects the generation under `strict`).
- **Pin a durable step:** `const pin = yield* kernel.pin`, pass `{ pin }` or rely on `CurrentPin` for nested calls, `yield* pin.release` when done.

## What the kernel does not do

1. **No domain types.** It has no thread, agent, model, workspace or storage concept. Those are plugins ([plan 02](../../plans/02-kernel-plugins.md)). Scope level names and participant kinds are registered data ([src/vocabulary.ts](src/vocabulary.ts)); the dispatcher sees ranks and opaque strings. Two defaults remain: a kernel without `scopes` uses the core vocabulary, and `localParticipant` is `{ id: 'local', kind: 'human' }`.
2. **No discovery or install.** It loads the plugin list it is given; file watching, content hashes, probation and revert are [`packages/plugin-host`](../plugin-host/README.md). The plugin manager checks a plugin's manifest (requirements, version ranges, machine resources) before a generation is built ([plugins/plugin-manager](../../plugins/plugin-manager/README.md#manifest)); the kernel itself has no manifest, dependency graph or scoped plugin services, and a missing service fails a setup, not a named dependency check.
3. **No worker unload.** Imported modules stay in memory for the process lifetime; generations close their scopes, not their module. Worker-based placement is a plan 02 item.
4. **No transport, config or storage.** The runtime composes those; the transport speaks `invokeEncoded`/`streamEncoded`.
5. **No durable execution.** A pin records behavior; journals, timers, approvals-across-restarts are [`plugins/runs`](../../plugins/runs/README.md).
6. **No mandatory observability.** `observe`, `DecisionLog` and tracing are opt-in; an unextended operation is a direct call.
7. **No unbounded plan cache.** Keyed plans are evicted least recently used beyond `planCacheCapacity`; an evicted plan recompiles on its next call. Invariant plans are one per operation and never evicted.
8. **No composition store.** `arrangeContributions` applies one; where compositions live, their history and who may change them is [`plugins/compositions`](../../plugins/compositions/README.md).
9. **No `locked` flag.** `force` (rejected below the scope model's force floor) is the only authority escalation; plan 01's explicit lock is not implemented.

What stays here is the bootstrap and the security floor: the dispatcher, plan compiler, generations and drain, pin enforcement, `KernelHandle` and mandatory approval enforcement. A plugin cannot supply the dispatcher that invokes it, and no configurable policy may weaken a `Deny`, trust or an approval. Vocabulary, presentation (codec, hint text), storage and approval UI sit behind seams (`ScopeModel`, `EncodedBoundary`, `DecisionLog`, `planCachePolicy`) or in plugins. Open follow-ups (single-use grants, hint text, `Defer` composition, built-in id claims) are rows in [plans/31](../../plans/31-deferred.md#kernel).

## Performance

`packages/kernel/bench/invoke.ts` warms up 5,000 iterations, then measures 50,000 calls per row with `performance.now()` inside one Effect program. Run it on an idle machine:

```sh
node packages/kernel/bench/invoke.ts 50000
```

Measured on 2026-11-24, Apple M4 (10 cores), Node 24.11.1, `effect@4.1.5`; re-measured on 2026-11-30 on a development laptop and on a Linux box, three rounds each, median per row:

| Workload                                                 | M4 reference | M1 Pro, 2026-11-30  | Ryzen 7 3800X, 2026-11-30 |
| -------------------------------------------------------- | ------------ | ------------------- | ------------------------- |
| Direct Effect call (no kernel)                           | 106          | 122 (119–165)       | 210 (200–252)             |
| `kernel.invoke`, no contributions (direct plan)          | 783          | 951 (950–962)       | 1,790 (1,781–1,796)       |
| `kernel.invoke`, `admit` + `around` + `finalize`         | 3,607        | 3,438 (3,381–3,526) | 6,812 (6,812–6,913)       |
| `kernel.invoke`, one detached observer                   | —            | 2,919 (2,889–2,940) | 5,404 (5,402–5,406)       |
| `kernel.invoke`, project-scoped impl (keyed plan lookup) | 1,228        | 1,500 (1,461–1,513) | 2,803 (2,685–3,916)       |

The M1 Pro column is the laptop this repo is developed on (macOS 26.5.1, Darwin 25.5.0, Node 24.11.1, `effect@4.1.5`), `node packages/kernel/bench/invoke.ts 50000` three times in a row, load average 5.3–5.7 before and after each round, no other bench running; the min–max spread is in parentheses. A 2021 laptop three Apple Silicon generations behind the M4 reference lands within 1.25× on every kernel row (direct plan 1.2×, `admit` + `around` + `finalize` 0.95×, keyed lookup 1.2×), so nothing there needed a profile; the bare Effect call is the row the spread dominates (119–165 ns). The M4 run predates the observer row, hence the dash.

The Ryzen 7 3800X column is a 16-thread WSL2 Linux box (`emi-fixe`, 8 cores, x86_64, Node 24.22.3 — newer than the pinned 24.11.1, and the only Node it has), the same three rounds, load average 1.6–2.4 on 16 threads before and after each round. Four rows sit at or above 2× the M4 reference (bare Effect call 2.0×, direct plan 2.3×, keyed lookup 2.3×, `admit` + `around` + `finalize` 1.9×), so one `node --cpu-prof --cpu-prof-dir=… packages/kernel/bench/invoke.ts 50000` was taken: the frame that owns the gap is Effect's own fiber interpreter, `runLoop` (`node_modules/effect/dist/internal/effect.js:466`, 9.8 % self time, with `evaluate` at line 408 for 4.2 % and `makeExit` 3.6 %), ahead of every kernel frame (`kernel.ts:665` 4.6 %, `plan.ts:296` 2.2 %, `plan-cache.ts:25` 1.7 %). A 2019 Zen 2 core runs the same interpreted loop at roughly half the M4's per-call speed; nothing here is a kernel regression, and the fix, if one is wanted, is the loop the bench measures, not the plan path. The last keyed-lookup round of the quiet set (3,916 ns) is an outlier the spread keeps visible; the median stands, and an earlier set at load average 3.7 agreed to within 3 %.

Reading it: a direct plan costs one context read and one map lookup and is 7.4× a bare Effect call — cheap in absolute terms, not free. The earlier audit measured 118 / 797 / 1,275 / 3,353 ns on the same machine; expect run-to-run variance of a few percent, and do not compare across machines. Speed claims belong in this bench, not in tests.

Bounded plan cache (P-10), same machine under load (load average ≈ 16, other agents running), `node packages/kernel/bench/invoke.ts 500000`, median ns/call: before (3 runs) 688 direct plan / 2,708 admit+around+finalize / 1,104 keyed lookup; after (8 runs) 667 / 2,843 / 1,136. The direct plan does not touch the LRU (its path is unchanged); the keyed lookup pays one `Map` delete + set per hit, within run-to-run noise here.

Kernel scope changes (plan 18: unforgeable grants, registered scope model, boundary module), same machine under load (load average ≈ 15), `node packages/kernel/bench/invoke.ts 500000`, ns/call: before 644 direct plan / 2,431 admit+around+finalize / 1,013 keyed lookup; after (2 runs) 638 and 659 / 2,536 and 2,421 / 1,173 and 1,029. The direct plan path is unchanged; the keyed key now walks the registered levels instead of five fixed fields, within run-to-run noise here.

Observer failure hook (`onObserverFailure`, each observer wrapped in `catchCause` inside the detached fiber), Apple Silicon laptop under heavy load (several agents running tests), `node packages/kernel/bench/invoke.ts 500000`, ns/call over 3 runs each: before 777 / 1,808 / 1,130 direct plan, 2,418 / 5,347 / 4,576 one observer; after 957 / 1,383 / 875 direct plan, 2,596 / 4,184 / 4,368 one observer. The direct plan never reaches `notify` (path unchanged); the observer row adds one `catchCause` per observer, inside run-to-run noise on this loaded machine. The bench gained the `one detached observer` row for this measurement.

Second architecture and second runtime (ledger P4), same bench and same 50,000 iterations: measured on 2026-11-29 on a 12-thread Linux box (AMD Ryzen 5 2600, 6 cores / 12 threads, 3.4 GHz max), Linux 6.18.65, `effect@4.1.5`, five runs per runtime — Node 24.21.0, and bun 1.4.4, which is not on that box's `PATH` and was run from its nix store path. The box is shared with other executors: load average stayed between 7.2 and 7.5 on 12 threads for the whole series.

| Workload                                                 | Node ns/call, median (min–max) | bun ns/call, median (min–max) |
| -------------------------------------------------------- | ------------------------------ | ----------------------------- |
| Direct Effect call (no kernel)                           | 282 (277–304)                  | 182 (153–208)                 |
| `kernel.invoke`, no contributions (direct plan)          | 2,576 (2,423–2,647)            | 2,186 (2,022–2,323)           |
| `kernel.invoke`, `admit` + `around` + `finalize`         | 10,695 (10,194–14,675)         | 7,152 (6,216–7,417)           |
| `kernel.invoke`, one detached observer                   | 9,904 (7,982–10,170)           | 9,224 (8,378–10,137)          |
| `kernel.invoke`, project-scoped impl (keyed plan lookup) | 5,103 (3,704–5,188)            | 3,754 (3,366–4,088)           |

Reading it: every Node row is 2.5–4× and every bun row 1.7–3× its Apple M4 figure above, on a 2018 desktop CPU shared with other agents — a different machine is a different measurement, not a slower kernel, and neither column is a speedup over the other. Dispersion follows the load: the decorated and observer rows swing 30–40% between runs (one Node run measured 14,675 on `admit` + `around` + `finalize`), while the bare Effect call and the direct plan stay inside 10%, so read rows three and four as approximate. Bun lowers the decorated rows here and leaves the observer row where Node has it, which is one machine's worth of evidence, not a ranking.

## Tests

```sh
pnpm exec vitest run packages/kernel
```

Seven test files (plus fixtures), 58 tests: [test/arrangement.test.ts](test/arrangement.test.ts) covers arrangements (above); [test/operations.test.ts](test/operations.test.ts) covers the six phases, direct plans, replacement with `previous`, same-slot conflict and `overrides`, bands/constraints/cycles/dangling ids, guard combination and `DecisionLog`, scopes and participant matching, observers/finalizers, subscription decoration and restart, make-before-break, rejected reloads, failed setups, pinned behavior with live guards, and nested workflow composition; [test/boundary.test.ts](test/boundary.test.ts) covers plugin services, the encoded boundary, identity and `changes`, `PlanDrift`, a stored pin in a new process, nested pinned calls, strict reload, pin identity scope, approval grants, `DecisionLog` fallback and finite restart subscriptions; [test/observability.test.ts](test/observability.test.ts) covers the LRU plan cache (capacity, recency, evictions), stream `Started`/`Element`/`Completed`/`Failed`, `Denied`/`Asked` observe events, the default decision ring, an observer that dies reported to `onObserverFailure` while the next observer still runs, wire error hints and decoding a hintless error from an older peer; [test/refresh.test.ts](test/refresh.test.ts) covers `refresh` and `KernelHandle`; [test/approval.test.ts](test/approval.test.ts) covers unforgeable grants (hand-built, copied, replayed and foreign grants are ignored; a plugin cannot mint one for a nested call) and the setup-only issuer claim; [test/scope-model.test.ts](test/scope-model.test.ts) covers the registered scope model and the plan cache policy seam. The boundary file also covers a pinned run's stored input decoding with the pinned contract.
