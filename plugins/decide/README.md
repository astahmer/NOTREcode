# @notrecode/decide

The decision seam: one yes-or-no question against written criteria and the evidence for it, answered with a verdict and
a reason. A plan step's `Judge` condition asks through it instead of letting the agent that did the work grade itself;
any other judgement (a review gate, a rollout analysis) calls the same operation.

## The operation

`decide.ask` — `{ question, criteria, evidence?, model? }` → `{ verdict: 'pass' | 'fail', reason, decidedBy, model,
costMicros }`.

- `question`: what must be decided, in one question a yes or no answers.
- `criteria`: the conditions a pass requires, each concrete and checkable.
- `evidence`: what to judge — commands and their output, a diff, a receipt id.
- `model`: the model this call judges with; defaults to the `decide.model` setting, else the cheapest model
  this installation can call.

Refusals: `DecideUndecided` when the rule layer is on, no rule or classifier decided, and `modelFallback` is off; `DecideNotConfigured` when no model can answer, and `DecideRefused` when the judge answered nothing
(`empty`), prose instead of a JSON verdict (`unreadable`) or a verdict outside `pass`/`fail` (`unknown-verdict`). A
judge that rambles is never a pass.

## The default implementation, and replacing it

The default is `decide/judge-turn`: one model turn that reads only the question, the criteria and the evidence — no
thread, no workspace, no tools — so whoever did the work cannot talk it into agreeing. It answers
`{"verdict":"pass"}` or `{"verdict":"fail","reason":"…"}`.

`decide.ask` is a seam, not a command a person runs: its exposure is `Internal`, so no agent gets a judge tool to call
on its own behalf. A plugin replaces the implementation by contributing an `impl` that overrides the default name:

```ts
contribute(decideAsk).impl({ name: 'jev', overrides: ['decide/judge-turn'], run: askJev })
```

A classifier, a rules engine or a dedicated judge model is such an adapter (the `@dshfiles/jev` plugin in
`~/dev/dshfiles/plugins` is the reference). The operation, its callers and its refusals stay the same, and `decidedBy`
names whatever answered so a verdict is traceable.

## A rule before the classifier

`decide.rules` puts a deterministic layer in front of Jev and the judge turn, as an `around` in the `outermost` band:
rule, then Jev, then whichever implementation is installed. It reads the `evidence` it was given as declared checks
and their exit codes — every code `0` is a pass, any other code a fail — and answers with
`decidedBy: 'decide/rule'`, no HTTP call and no model turn. Evidence that marks a receipt `stale` abstains, and so
does prose with no exit code: the layer never guesses a pass.

`decide.rules` is one object setting, written whole: `notre config set decide.rules '{"modelFallback":true}'`. The fields:

1. `decide.rules.enabled` — `false` by default.
2. `decide.rules.modelFallback` — `false` by default. With the layer on and nothing proving the answer, the call
   refuses with `DecideUndecided` (a hint names the evidence shape and this setting) instead of spending a turn to
   guess. Set it to `true` to keep the judge turn as the last fallback.

## A guard before every rule

A call that names `guardId` is answered from that stored guard (`guards.eval`, plan 32 G5) before the rules, Jev and
the judge turn: `met` passes and `unmet` fails with its residual, both with `decidedBy: 'decide/guard'`, no HTTP call and
no model turn. `unknown` is never a verdict, so it falls through to the rest of the chain. A guard that cannot be read
(no such id, the guards plugin not loaded) refuses with `DecideUndecided` instead of letting a model guess. It is on
whether `decide.rules` is or not; a call without `guardId` skips it.

## Jev, the built-in second opinion

`decide.jev` turns TypeSafe's Jev classifier (`POST /v1/systemone`, the wire shape `@dshfiles/jev` speaks) on for
this installation. It is off by default because it spends one API call per uncached verdict on the owner's key, and
it is an `around` contribution, not a replacement: Jev answers first, and **abstains** — so the judge turn decides,
exactly as it would without the classifier — on a missing key, a timeout, a refused status, an answer the client
cannot read, or a spent budget. `decidedBy` says which of the two answered (`decide/jev` or `decide/judge-turn`).

`decide.jev` is one object setting: `notre config set decide.jev '{"enabled":true,"credential":"secret:JEV_API_KEY"}'`
writes the `plugins.builtin.decide.config.jev` section whole, so a partial write replaces it. The fields:

1. `decide.jev.enabled` — `false` by default.
2. `decide.jev.credential` — a `secret:ALIAS` reference, `secret:JEV_API_KEY` by default (or `notre secrets set JEV_API_KEY`);
   point it at `secret:DSH_JEV_MEMORY` to reuse the key dshfiles already keeps. Resolved server-side, once per call.
3. `decide.jev.endpoint` — `https://api.typesafe.ai/v1/systemone`; `decide.jev.model` — `jev-latest`.
4. `decide.jev.timeoutMillis` — the whole call, 4 000 by default. The request is aborted at that bound, so a socket
   that never answers cannot hold the caller.
5. `decide.jev.threshold` — the probability at or above which the criteria hold (0.5). `decide.jev.cacheEntries` —
   verdicts kept by input hash per generation, 256 by default, `0` to cache nothing. A cache hit sends no request.
6. `decide.jev.budget` — `calls` per rolling `windowMillis` for this installation (500 per day by default), so an
   opt-in classifier cannot run away on a shared key.

### Images

`decide.ask` takes up to 8 `images` (`{ mediaType: 'image/png' | 'image/jpeg', base64 }`, at most 16 MiB each) next
to the evidence: a screenshot of the page a step had to fix, a rendered chart. Jev reads them as `assets`: each image
gets a placeholder named by its content, the placeholder is appended to the text Jev classifies, and the request carries
the `TypeSafe-Danger-Zone-Images: true` header the endpoint requires (without it, Jev answers 400). `jev-latest` reads
images since Jev 1.14; Jev wants 280 to 1568 px per side, and a request it refuses for its images abstains with a hint
that says so. The same image is the same input for the verdict cache, a different one is not. When Jev abstains, the
judge turn gets the images as attachments and, with no `model` named and no `decide.model`, picks the cheapest model
with vision; a judge model without vision reads a note about each image instead.

Every call leaves one `jev classify` span and one record in the adapter's audit ledger — when it finished, how long it
took, the verdict, Jev's probability, the tokens the endpoint reported and a content address of the inputs. The key,
the question, the criteria, the text and the images are never recorded.

## Who asks the judge, and adding a judge from config

`decide.callers` (`notre decide callers`, Settings › Decide) lists every place that asks `decide.ask` in this generation:
the plugin, the operation whose run asks, the question, the setting that turns it on and whether it is on. A plugin
that asks declares itself next to its other contributions, inert while no judge is loaded:

```ts
DecisionCallers.declare({ plugin: 'backlog', callers: [{ id: 'readiness', operation: 'backlog.start', question, setting: 'backlog.readinessAdvice', active }] })
```

The owner can read `decide.stats` on the running server with `from` and `until` in Unix milliseconds.
The window includes its start and excludes its end. Pass `caller` as `plugin/id` on `decide.ask` to match the
declaration. Calls without it appear under `unattributed`. Only callers with activity have a row.
The server retains the last 4,096 calls in memory for this generation and flags partial history with `truncated`.
A pass or fail counts as answered. An error counts only as asked. Elapsed milliseconds cover finished attempts,
cost sums reported microdollars, and `by` counts answers by implementation. For a caller that links a later human action,
`reviewed` counts answers with a recorded choice. Divide `overruled` by `reviewed` for the override rate.
Without a linked human choice, `overruled` is unknown (`null`).

Memory clean-up links each judge-suggested archive to the proposal item it created. Applying it accepts the
suggestion. Dismissing it overrides the suggestion. Neither action establishes whether the note was accurate.
Only a person acting for themselves counts. A preview, stale item, automated change or retry adds no label.
The time window selects the original calls, so later choices can update an earlier window while those calls
are still in memory. Restarting the server or replacing the plugin loses pending links.

The separate self-improve signal classifier calls the model directly and does not pass through this operation.

Today's callers: a plan step's `Judge` condition (`plans`), backlog readiness, goal stalls, memory supersede and
rerank, watchtower's weak detections, delegation hand-backs (off unless `delegation.handbackAdvice` is `decide`), the integration queue's flakes, self-improve signals, the
approval risk advice, notification urgency and the components NOTREui suggests for an answer.

`decide.gates` adds a judge in front of any operation without code: each entry
(`{ operation, question, criteria, model? }`) is one `admit` guard on that operation. Before the call runs, the judge
reads the question and criteria against the call's input (its first 8 000 characters); a `fail` refuses the call with
the judge's reason, and a judge that cannot answer refuses it too, because the owner asked for the gate. The judge's
own `decide.*` operations cannot be gated. None by default: each gated call spends one judge call.

## Settings

1. `decide.model`: the model the default judge uses when the call names none.
2. `decide.maxOutputTokens`: output tokens one verdict may spend (default 1 000).
3. `decide.gates`: judges in front of operations, above (none by default).

## Status

Ships with the data and operations chunk of `plans/32-plans-as-steps.md`; its first caller is a plan step's `Judge`
condition, wired by the engine chunk.
