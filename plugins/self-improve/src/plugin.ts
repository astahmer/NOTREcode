import { DecisionCallers } from '@notrecode/runtime-contracts/decision-advice'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { improvePanel } from './ui-metadata.ts'
import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { delegationChain } from '@notrecode/kernel/delegation'
import { type ApprovalRequired, type OperationDenied } from '@notrecode/kernel/errors'
import { CurrentInvocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { invoke, Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { modelsInvoke } from '@notrecode/models/contracts'
import { type RunSummary, runsReject, runsRetry } from '@notrecode/runs/contracts'
import { RunReason } from '@notrecode/runs/run-control'
import { migrate } from '@notrecode/storage'
import { type Message, messagesSend } from '@notrecode/threads/contracts'
import { fsApplyPatch } from '@notrecode/tools-core/contracts'
import { Workspace } from '@notrecode/tools-core/workspace'
import { Cause, Clock, Effect, Exit, FileSystem, Option, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  type FrictionEvent,
  improveApply,
  improveDismiss,
  improvePatterns,
  improveProposals,
  improveRecord,
  improveRetro,
  improveRetros,
  improveReview,
  improveSignals,
  improveVerdict,
  ImproveRefused,
  operations,
  type PatternObservation,
  type Proposal,
  ProposalApplyFailed,
  ProposalNotFound,
  ProposalNotOpen,
  ProposalRejected,
  type Retro,
  type RetroSkip,
  type Signal,
  type SignalKind,
} from './contracts.ts'
import { patternKindOf } from './patterns.ts'
import { makeRetroWake, retroWakeMigrations } from './retro-wake.ts'
import { SignalAdvice } from './signal-advice.ts'
import { Friction } from './signals.ts'
import { defaultThresholds, SelfImproveOptions, defaultIgnoredSlow } from './settings.ts'
import { dayMillis, makeStore, migrations, type SignalQuery, type Store, utcDayStart } from './store.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

export { SelfImproveOptions } from './settings.ts'

const defaultReviewModel = 'deepseek/deepseek-chat'

const decodeOptions = Schema.decodeUnknownEffect(SelfImproveOptions)

/**
 * The retro's own participant: its model calls are charged here, never to the trigger that fired the review nor to the
 * person (or their agent) who asked for it. A `budgets` definition scoped to this participant bounds it from outside;
 * `review.dailyCeilingMicros` bounds it here, per installation and UTC day.
 */
const retroParticipant: Participant = { id: 'self-improve:retro', kind: 'service' }

const coverageLines = [
  { status: 'Oldest matching event kept: {oldestEventAt|time|default:none}. Gaps are possible.' },
  { status: 'First day with matching counts (UTC): {oldestDailyAt|time|default:none}' },
]

/** `usage.report` is another plugin's operation, so it is called by id and read as the two fields the ceiling needs. */
const RetroUsage = Schema.Struct({ groups: Schema.Array(Schema.Struct({ costMicros: Schema.Number })) })
const decodeRetroUsage = Schema.decodeUnknownOption(RetroUsage)

/** Threads whose last author kind the correction collector remembers; the oldest is forgotten beyond it. */
const maxTrackedThreads = 1_000

const errorTagOf = (error: unknown): string =>
  typeof error === 'object' && error !== null && '_tag' in error && typeof error._tag === 'string' ? error._tag : 'Defect'

/**
 * A tagged error without a `message` (`WorkspaceNotFound { thread }`) is described by its scalar fields, so its sample
 * says which thread instead of repeating the tag three times.
 */
const errorTextOf = (error: unknown): string => {
  if (typeof error !== 'object' || error === null) return String(error)
  const message = 'message' in error && typeof error.message === 'string' ? error.message : ''
  const hint = 'hint' in error && typeof error.hint === 'string' ? ` (hint: ${error.hint})` : ''
  if (message !== '') return `${message}${hint}`
  const fields = Object.entries(error)
    .filter(([key, value]) => key !== '_tag' && key !== 'hint' && (typeof value === 'string' || typeof value === 'number'))
    .map(([key, value]) => `${key}=${String(value)}`)
  return `${fields.join(' ')}${hint}`.trim()
}

const excerptOfFailure = (error: unknown): string => {
  const tag = errorTagOf(error)
  const text = errorTextOf(error)
  return text === '' ? tag : `${tag}: ${Friction.errorSignature(text)} — ${text}`
}

const proposalLines = [
  {
    each: 'proposals',
    lines: ['{id}  {status}  {target}  {title}  ({hits} hits, {threads} thread(s))'],
    empty: 'no proposals',
  },
]

/**
 * What the loop reads of `budgets.status`: enough to say whether it may spend and, if not, what a person changes. Declared
 * here rather than imported, so the plugin boots without `@notrecode/budgets` and an installation without it fails closed.
 */
const BudgetCeiling = Schema.Struct({
  metric: Schema.String,
  window: Schema.String,
  spent: Schema.Number,
  limit: Schema.Number,
  remaining: Schema.Number,
  state: Schema.String,
})
const decodeCeilings = Schema.decodeUnknownOption(Schema.Array(BudgetCeiling))

/** What the loop reads of `budgets.get` when no spend is listed: whether this budget has to list one. */
const CeilingEntry = Schema.Struct({
  entry: Schema.Struct({
    budget: Schema.Struct({ scope: Schema.String, subject: Schema.optionalKey(Schema.String), enabled: Schema.optionalKey(Schema.Boolean) }),
  }),
})
const decodeCeilingEntry = Schema.decodeUnknownOption(CeilingEntry)

/** Rendered once as data: `notre improve …`, the TUI and the palette print the same text (dogfooding F19: they printed JSON). */
const exposures = exposeTools({
  name: 'self-improve',
  entries: [
    {
      _tag: 'Tool' as const,
      operation: improveSignals.id,
      render: {
        _tag: 'Table' as const,
        rows: 'signals',
        columns: [
          { label: 'HITS', value: '{hits}' },
          { label: 'THREADS', value: '{threads}' },
          { label: 'RECURRING', value: '{recurring|yes:yes|no:-}' },
          { label: 'KEY', value: '{key}' },
        ],
        empty: 'no friction recorded yet: failed and slow calls, rejected approvals, retries and corrections show up here.',
        after: [
          ...coverageLines,
          { status: '[[{@count|unless:0} signal(s) from {events} event(s); `notre improve review` turns the recurring ones into proposals]]' },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: improvePatterns.id,
      render: {
        _tag: 'Table' as const,
        rows: 'patterns',
        columns: [
          { label: 'KIND', value: '{kind}' },
          { label: 'HITS', value: '{hits}' },
          { label: 'THREADS', value: '{threads}' },
          { label: 'KEY', value: '{key}' },
        ],
        empty:
          'no session patterns recorded yet: a reported event with an observation (a wrong landing, a HEAD-moving git command, a short answer) is grouped here.',
        after: [{ status: '[[{@count|unless:0} pattern(s); samples are redacted, untrusted evidence]]' }],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: improveReview.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          ...proposalLines,
          ...coverageLines,
          {
            when: 'skipped.reason',
            lines: [
              { status: '[[skipped the paid retro: {skipped.spentMicros|dollars} spent of {skipped.ceilingMicros|dollars}, resets {skipped.resetsAt|time}]]' },
            ],
          },
          { each: 'warnings', lines: [{ status: 'warning: {.}' }] },
          { status: '[[{proposals|count|unless:0} open proposal(s): `notre improve apply <id> --yes` or `notre improve dismiss <id> --reason …`]]' },
        ],
      },
    },
    { _tag: 'Tool' as const, operation: improveProposals.id, render: { _tag: 'Text' as const, lines: proposalLines } },
    {
      _tag: 'Tool' as const,
      operation: improveRetros.id,
      render: {
        _tag: 'Table' as const,
        rows: 'retros',
        columns: [
          { label: 'AT', value: '{at|time}' },
          { label: 'OUTCOME', value: '{outcome}' },
          { label: 'PROPOSALS', value: '{proposals}' },
          { label: 'MODEL', value: '{model|default:-}' },
          { label: 'REASON', value: '{reason|default:-}' },
        ],
        empty:
          'the loop has not fired yet: it runs on a trigger only when plugins.builtin.self-improve.config.retro.enabled is set, and every skip it records says why.',
      },
    },
    {
      _tag: 'Tool' as const,
      operation: improveRetro.id,
      render: {
        _tag: 'Text' as const,
        lines: ['{outcome}  {proposals} proposal(s)  {model|default:rules only}', { status: '[[{reason}]]' }],
      },
    },
    { _tag: 'Tool' as const, operation: improveRecord.id },
    { _tag: 'Tool' as const, operation: improveDismiss.id },
    {
      _tag: 'Tool' as const,
      operation: improveVerdict.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          '{proposal.id}  {proposal.status}  {proposal.verdict}  {proposal.key}  ({proposal.hits} hits, {proposal.threads} thread(s))',
          { each: 'warnings', lines: [{ status: 'warning: {.}' }] },
          { status: '[[verdict recorded: {proposal.verdict}; a `helped` one is watched for review.watchDays]]' },
        ],
      },
    },
    { _tag: 'Tool' as const, operation: improveApply.id, destructive: true },
  ],
})

/**
 * A self-improvement loop as a plugin: collectors record friction (failed and slow calls, rejected approvals, retried
 * runs, user corrections) into this plugin's own SQLite tables; `improve.review` turns recurring signals into proposals
 * a human reviews, dismisses or applies. Nothing changes a file without `improve.apply` and `confirm: true`.
 */
export const makeSelfImprovePlugin = (input: SelfImproveOptions = {}) =>
  definePlugin({
    id: 'self-improve',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const options = yield* decodeOptions(input)
      const sql = yield* SqlClient.SqlClient
      const thresholds = { threads: options.recurring?.threads ?? defaultThresholds.threads, hits: options.recurring?.hits ?? defaultThresholds.hits }
      // The wake table exists only where a thread is named: an unset setting keeps the schema and every insert unchanged.
      const retroThread = options.retroThread
      const tablesReady = yield* Effect.cached(
        Effect.provideService(
          migrate({ plugin: 'self-improve', migrations: retroThread === undefined ? migrations : [...migrations, ...retroWakeMigrations] }),
          SqlClient.SqlClient,
          sql,
        ),
      )
      const store = makeStore({ sql, maxEvents: options.maxEvents ?? 5_000, tablesReady })
      const frictionReport = (query: SignalQuery) =>
        Effect.gen(function* () {
          const raw = yield* store.signals(query)
          const daily = yield* store.daily(query)

          return { signals: raw.signals, events: raw.events, oldestEventAt: raw.oldestEventAt, daily, oldestDailyAt: daily[0]?.day ?? null }
        })
      const kernelHandle = yield* KernelHandle
      const retroWake =
        retroThread === undefined ? undefined : makeRetroWake({ kernel: kernelHandle.current, sql, tablesReady, threadId: retroThread, thresholds })
      const slowMs = options.slowMs ?? 30_000
      const collectors = options.collectors ?? {}
      const reviewOptions = options.review
      const review = reviewOptions?.enabled === true ? reviewOptions : undefined
      // The judge `signalAdvice: 'decide'` asks: the review's model (or the review's default), one short answer per
      // classification. Never called with the setting off, which is why turning it on is the only thing that spends.
      const adviceJudge = SignalAdvice.judge({ model: reviewOptions?.model ?? defaultReviewModel })
      const ceilingMicros = reviewOptions?.dailyCeilingMicros
      const retroOptions = options.retro
      const minEvents = reviewOptions?.minEvents ?? 5
      const cooldownMillis = (retroOptions?.cooldownMinutes ?? 60) * 60 * 1_000
      const ignoredErrors = new Set(options.ignoreErrors ?? ['RunSuspended'])
      const ignoredSlow = new Set(options.ignoreSlow ?? defaultIgnoredSlow)
      // Optional: the review then skips its duplicate-rule check, and apply names the workspace root when it has one.
      const workspace = yield* Effect.serviceOption(Workspace)
      const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem)

      const record = (event: {
        readonly kind: SignalKind
        readonly key: string
        readonly excerpt: string
        readonly operationId: string | null
        readonly durationMs: number | null
        readonly observation?: PatternObservation | undefined
        readonly runId?: string | undefined
      }) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const recorded: FrictionEvent = {
            id: WallClock.randomId(),
            key: event.key.slice(0, 200),
            kind: event.kind,
            operationId: event.operationId,
            thread: invocation.scope.thread ?? null,
            participantKind: invocation.participant.kind,
            excerpt: Friction.excerptOf(event.excerpt),
            durationMs: event.durationMs,
            at: yield* Clock.currentTimeMillis,
          }
          yield* store.insertEvent(recorded)
          const pattern =
            event.observation === undefined
              ? undefined
              : yield* SignalAdvice.apply({
                  mode: options.signalAdvice,
                  classified: patternKindOf(event.observation),
                  observation: event.observation,
                  judge: adviceJudge,
                })
          if (pattern !== undefined) yield* store.putPattern({ event: recorded, kind: pattern, runId: event.runId ?? null })
          if (retroWake !== undefined) yield* Effect.asVoid(retroWake.onRecorded(recorded.key))

          return recorded
        })

      /** The session-pattern ledger is evidence: a person reads it, or an agent acting for one. A bare automation cannot. */
      const requirePerson = Effect.gen(function* () {
        const invocation = yield* CurrentInvocation
        if (invocation.participant.kind === 'human' || invocation.participant.onBehalfOf?.kind === 'human') return
        return yield* new ImproveRefused({
          message: `only a person, or an agent acting for one, reads the session-pattern ledger; ${invocation.participant.id} is a ${invocation.participant.kind}`,
          hint: 'Run `notre improve patterns`, or have the retro thread (an agent acting for its owner) run it.',
        })
      })

      /** Collectors never fail or slow the call they observe beyond one insert; a storage failure is logged. */
      const quietly = <R>(effect: Effect.Effect<unknown, unknown, R>) =>
        Effect.catchCause(Effect.asVoid(effect), cause => Effect.logWarning('self-improve: could not record a friction event', { cause: Cause.pretty(cause) }))

      const timedEach = contributeEach({
        select: operation =>
          (operation.kind === 'mutation' || (operation.kind === 'query' && collectors.queries === true)) && !operation.id.startsWith('improve.'),
        build: ({ id: operationId }) => ({
          phase: 'around',
          name: 'friction-timing',
          band: 'outermost',
          wrap: next => callInput => {
            const run = next(callInput)
            if (!Effect.isEffect(run)) return run
            return Effect.gen(function* () {
              const started = yield* Clock.currentTimeMillis
              const exit = yield* Effect.exit(run)
              const durationMs = (yield* Clock.currentTimeMillis) - started
              if (Exit.isFailure(exit)) {
                const error = Cause.squash(exit.cause)
                const tag = errorTagOf(error)
                // A short prefix also raises RunNotFound. Keep that actionable failure.
                const missingRun = operationId === 'runs.get' && tag === 'RunNotFound' && errorTextOf(error).startsWith('no run ')
                const limited = operationId === 'runs.body' && tag === 'RunBodyFailed' && RunReason.namesLimit(errorTextOf(error))
                if (collectors.failures !== false && !Cause.hasInterruptsOnly(exit.cause) && !ignoredErrors.has(tag) && !limited && !missingRun) {
                  yield* quietly(
                    record({
                      kind: 'failure',
                      key: `failure:${operationId}:${tag}`,
                      excerpt: excerptOfFailure(error),
                      operationId,
                      durationMs,
                    }),
                  )
                }
              } else if (collectors.slow !== false && durationMs >= slowMs && !ignoredSlow.has(operationId)) {
                yield* quietly(record({ kind: 'slow', key: `slow:${operationId}`, excerpt: `${operationId} took ${durationMs} ms`, operationId, durationMs }))
              }
              return yield* exit
            })
          },
        }),
      })

      const recentAuthors = new Map<string, string>()
      const observeMessage = (message: Message) =>
        Effect.gen(function* () {
          // Mails and wakes come from an automation: one between an agent's answer and the person's reply changes neither.
          if (message.author.kind !== 'human' && message.author.kind !== 'agent') return
          const previous = recentAuthors.get(message.thread)
          recentAuthors.delete(message.thread)
          recentAuthors.set(message.thread, message.author.kind)
          if (recentAuthors.size > maxTrackedThreads) {
            const oldest = recentAuthors.keys().next()
            if (oldest.done !== true) recentAuthors.delete(oldest.value)
          }
          if (message.author.kind !== 'human' || previous !== 'agent') return
          const text = message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')
          yield* Effect.forEach(
            Friction.correctionThemesOf(text),
            theme =>
              quietly(
                record({ kind: 'correction', key: `correction:${messagesSend.id}:${theme}`, excerpt: text, operationId: messagesSend.id, durationMs: null }),
              ),
            { discard: true },
          )
        })

      const runSignal = (kind: 'approval-rejected' | 'run-retried', operationId: string, run: RunSummary, reason: string | undefined) =>
        quietly(
          record({
            kind,
            key: `${kind}:${operationId}:${run.kind}`,
            excerpt: reason ?? run.reason ?? `${run.kind} is ${run.state} after ${operationId}`,
            operationId,
            durationMs: null,
          }),
        )

      const collectorContributions = [
        ...(collectors.failures === false && collectors.slow === false ? [] : [timedEach]),
        ...(collectors.runs === false
          ? []
          : [
              whenLoaded(
                contribute(runsReject).around({
                  name: 'friction-runs',
                  wrap: next => callInput =>
                    Effect.tap(next(callInput), output =>
                      output.recorded ? runSignal('approval-rejected', runsReject.id, output.run, callInput.reason) : Effect.void,
                    ),
                }),
              ),
              whenLoaded(
                contribute(runsRetry).around({
                  name: 'friction-runs',
                  wrap: next => callInput => Effect.tap(next(callInput), run => runSignal('run-retried', runsRetry.id, run, undefined)),
                }),
              ),
            ]),
        ...(collectors.corrections === false
          ? []
          : [
              whenLoaded(
                contribute(messagesSend).around({ name: 'friction-corrections', wrap: next => callInput => Effect.tap(next(callInput), observeMessage) }),
              ),
            ]),
      ]

      const askModel = (signals: ReadonlyArray<Signal>, model: string, maxOutputTokens: number) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const parts = yield* Stream.runCollect(
            kernel.stream(modelsInvoke, {
              model,
              system: Friction.reviewSystemPrompt,
              messages: [{ role: 'user', content: Friction.reviewUserPrompt(signals) }],
              maxOutputTokens,
            }),
          )

          return Array.from(parts)
            .flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : []))
            .join('')
        })

      /** Lines a patch adds, without the `+` prefix: a numbered rule the duplicate check compares with AGENTS.md. */
      const addedRuleOf = (patch: string): string =>
        patch
          .split('\n')
          .filter(line => line.startsWith('+') && !line.startsWith('+++'))
          .map(line => line.slice(1))
          .join(' ')

      /** A model patch that only restates an existing AGENTS.md rule is dropped: the rule is amended, never duplicated. */
      const duplicateRuleWarning = (input: { readonly key: string; readonly rule: string }) =>
        Effect.gen(function* () {
          if (Option.isNone(workspace) || Option.isNone(fileSystem)) return undefined
          const read = yield* Effect.exit(fileSystem.value.readFileString(`${workspace.value.root}/AGENTS.md`))

          if (Exit.isFailure(read)) return undefined
          if (!Friction.duplicateRuleOf({ existing: Friction.numberedRulesOf(read.value), candidate: input.rule })) return undefined
          return `the patch proposed for ${input.key} restates an AGENTS.md rule that already exists; amend that rule with \`deletes\` instead of adding a duplicate.`
        })

      /** A `helped` verdict whose key did not fall inside `review.watchDays` was a story, not a measurement: demote it. */
      const demoteHelped = (input: { readonly now: number; readonly watchDays: number; readonly warnings: Array<string> }) =>
        Effect.gen(function* () {
          const windowMs = input.watchDays * 24 * 60 * 60 * 1_000
          const watched = (yield* store.proposals({ status: 'all', limit: 200 })).filter(
            proposal => proposal.verdict === 'helped' && proposal.updatedAt + windowMs <= input.now,
          )
          yield* Effect.forEach(
            watched,
            proposal =>
              Effect.gen(function* () {
                const fresh = yield* store.countSince({ key: proposal.key, at: proposal.createdAt })
                if (fresh < proposal.hits) return
                yield* store.putProposal({
                  ...proposal,
                  verdict: 'confounded',
                  resolution: `watched for ${input.watchDays} day(s): ${fresh} new event(s) since the proposal, at least the ${proposal.hits} it started from, so the key did not fall.`,
                  updatedAt: input.now,
                })
                input.warnings.push(`${proposal.key}: a helped verdict was demoted to confounded; the key did not fall within ${input.watchDays} day(s).`)
              }),
            { discard: true },
          )
        })

      /**
       * What the retro's own participant spent since `from`, from `usage.report`. 0 when no usage store records calls
       * (nothing was counted, so nothing is claimed) and 0 when the report fails: a broken meter must not lose a review
       * that already has a ceiling.
       */
      const retroSpendSince = (from: number) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const report = yield* Effect.result(kernel.invokeEncoded('usage.report', { groupBy: 'participant', from, participant: retroParticipant.id }))

          if (report._tag === 'Failure') return 0
          const decoded = decodeRetroUsage(report.success)
          if (Option.isNone(decoded)) return 0
          return decoded.value.groups.reduce((total, group) => total + group.costMicros, 0)
        })

      const runReview = (reviewInput: typeof improveReview.input.Type) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const invocation = yield* CurrentInvocation
          const warnings: Array<string> = []
          yield* demoteHelped({ now, watchDays: reviewOptions?.watchDays ?? 14, warnings })
          const { signals, oldestEventAt, oldestDailyAt, daily } = yield* frictionReport({
            since: reviewInput.since,
            recurringOnly: true,
            limit: reviewInput.limit ?? 20,
            thresholds,
          })
          const reviewed = yield* Effect.forEach(signals, signal =>
            Effect.gen(function* () {
              const prior = yield* store.latestForKey(signal.key)
              if (prior === undefined || prior.status === 'open') return [{ signal, prior }]
              // No new evidence, no new attempt: a resolved key needs a recurring amount of fresh events first.
              const fresh = yield* store.countSince({ key: signal.key, at: prior.updatedAt })

              return fresh < thresholds.hits ? [] : [{ signal, prior: undefined }]
            }),
          )
          const candidates = reviewed.flat()
          const maxProposals = reviewOptions?.maxProposals ?? 3
          const fresh = candidates.filter(candidate => candidate.prior === undefined)
          const kept = new Set(fresh.slice(0, maxProposals).map(candidate => candidate.signal.key))
          if (fresh.length > maxProposals)
            warnings.push(
              `${fresh.length - maxProposals} new signal(s) wait for the next review: at most review.maxProposals (${maxProposals}) are proposed per review.`,
            )
          const bounded = candidates.filter(candidate => candidate.prior !== undefined || kept.has(candidate.signal.key))
          const proposals = new Map<string, Proposal>(
            bounded.map(candidate => {
              const rule = Friction.ruleProposalFor(candidate.signal)
              const prior = candidate.prior
              const modelRefined = prior !== undefined && prior.source === 'model' ? prior : undefined
              const target = modelRefined?.target ?? rule.target
              const proof = prior?.proof ?? (modelRefined === undefined ? rule.proof : Friction.proofForTarget(target))
              return [
                candidate.signal.key,
                {
                  id: prior?.id ?? WallClock.randomId(),
                  key: candidate.signal.key,
                  target,
                  title: modelRefined?.title ?? rule.title,
                  rationale: modelRefined?.rationale ?? rule.rationale,
                  hits: candidate.signal.hits,
                  threads: candidate.signal.threads,
                  samples: candidate.signal.samples,
                  evidence: candidate.signal.evidence,
                  proof,
                  deletes: prior?.deletes ?? 0,
                  verdict: null,
                  patch: prior?.patch ?? null,
                  source: prior?.source ?? 'rules',
                  model: prior?.model ?? null,
                  status: 'open',
                  resolution: null,
                  createdAt: prior?.createdAt ?? now,
                  updatedAt: now,
                },
              ]
            }),
          )
          let usedModel: string | null = null
          let skipped: RetroSkip | null = null
          if (review !== undefined && proposals.size > 0) {
            const dayStart = utcDayStart(now)
            const resetsAt = dayStart + dayMillis
            const spentMicros = yield* retroSpendSince(dayStart)
            // A person at the keyboard may spend on their own review; an automatic one only inside a ceiling.
            const automatic = !delegationChain(invocation.participant).some(hop => hop.kind === 'human')
            const blocked = ceilingMicros === undefined ? automatic : spentMicros >= ceilingMicros
            if (blocked)
              skipped = {
                reason:
                  ceilingMicros === undefined
                    ? 'no automatic retro: review.dailyCeilingMicros is unset, so nothing would bound an unattended review. Set plugins.builtin.self-improve.config.review.dailyCeilingMicros, or run `notre improve review` yourself; the rules-only proposals are kept.'
                    : `${retroParticipant.id} spent ${spentMicros} of its ${ceilingMicros} µ$ daily ceiling already, so the retro is skipped; the ceiling resets at ${new Date(resetsAt).toISOString()}. Raise review.dailyCeilingMicros to spend more today; the rules-only proposals are kept.`,
                spentMicros,
                ceilingMicros: ceilingMicros ?? null,
                resetsAt,
              }
            if (skipped !== null) warnings.push(skipped.reason)
          }
          if (review !== undefined && proposals.size > 0 && skipped === null) {
            const model = review.model ?? defaultReviewModel
            const sent = candidates.slice(0, review.maxSignals ?? 10).map(candidate => candidate.signal)
            // Charged to the retro's own participant, so the day's ceiling and any budget see the plugin's spend.
            const answer = yield* Effect.result(
              askModel(sent, model, review.maxOutputTokens ?? 1_200).pipe(withInvocation({ ...invocation, participant: retroParticipant })),
            )
            const parsed = answer._tag === 'Success' ? Friction.parseModelAnswer(answer.success) : undefined
            if (answer._tag === 'Failure')
              warnings.push(
                `the review model ${model} failed (${errorTagOf(answer.failure)}); rule proposals were kept. Check its account with models.list, or set review.enabled to false.`,
              )
            else if (parsed === undefined) warnings.push(`the review model ${model} did not answer with the expected JSON; rule proposals were kept.`)
            else {
              usedModel = model
              const refinements = yield* Effect.forEach(parsed, refined => {
                const patch = refined.patch ?? null
                const safePatch = patch !== null && Friction.patchTouchesOnlyGuidance(patch) ? patch : null
                const added = safePatch === null || Friction.deletedLinesOf(safePatch) > 0 ? '' : addedRuleOf(safePatch)
                return Effect.map(added === '' ? Effect.succeed(undefined) : duplicateRuleWarning({ key: refined.key, rule: added }), duplicate => ({
                  refined,
                  patch,
                  safePatch,
                  duplicate,
                }))
              })
              for (const { refined, patch, safePatch, duplicate } of refinements) {
                const base = proposals.get(refined.key)
                if (base === undefined) {
                  warnings.push(`the review model answered for unknown key ${refined.key.slice(0, 80)}; ignored.`)
                  continue
                }
                if (patch !== null && safePatch === null)
                  warnings.push(`the patch proposed for ${refined.key} touches files outside AGENTS.md, .agents/skills and docs; it was dropped.`)
                if (duplicate !== undefined) warnings.push(duplicate)
                const nextPatch = duplicate === undefined ? safePatch : null
                proposals.set(refined.key, {
                  ...base,
                  target: refined.target,
                  title: refined.title,
                  rationale: refined.rationale,
                  patch: nextPatch,
                  proof: Friction.proofForTarget(refined.target),
                  deletes: nextPatch === null ? 0 : Friction.deletedLinesOf(nextPatch),
                  source: 'model',
                  model,
                  verdict: null,
                })
              }
            }
          }
          const stored = [...proposals.values()]
          yield* Effect.forEach(stored, store.putProposal, { discard: true })
          if (signals.length === 0) {
            const below = yield* store.signals({ since: reviewInput.since, recurringOnly: false, limit: 200, thresholds })
            if (below.signals.length > 0)
              warnings.push(
                `no signal is recurring yet: ${below.signals.length} key(s) were seen in fewer than ${thresholds.threads} threads and fewer than ${thresholds.hits} times. \`improve.signals\` lists them; plugins.builtin.self-improve.config.recurring lowers the bar.`,
              )
          }

          return { proposals: stored, model: usedModel, skipped, warnings, oldestEventAt, oldestDailyAt, daily }
        }).pipe(Effect.withSpan('self-improve review'))

      /**
       * What the loop's ceiling says, or undefined when it may spend. An unreadable ceiling is a reason to stop, not to
       * spend: an unbounded fire is worse than a skipped one.
       */
      const ceilingOf = (id: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const read = yield* Effect.result(kernel.invokeEncoded('budgets.status', { id }))

          if (read._tag === 'Failure') {
            const failure = read.failure
            if (failure._tag === 'ResolutionError' && failure.kind === 'UnknownOperation')
              return `retro.budgetId names ${id}, which this installation cannot read: the budgets plugin is not loaded, so the retro did not spend. Enable it with \`notre plugins enable budgets\`, or clear retro.budgetId.`
            return `retro.budgetId names ${id}, which could not be read (${errorTagOf(failure)}), so the retro did not spend. Check \`notre budgets show ${id}\`, or clear retro.budgetId.`
          }
          const tightest = Option.getOrElse(decodeCeilings(read.success), () => []).toSorted((left, right) => left.remaining - right.remaining)[0]
          if (tightest === undefined) {
            const known = yield* kernel.invokeEncoded('budgets.get', { id }).pipe(Effect.option)
            const budget = Option.getOrUndefined(Option.flatMap(known, decodeCeilingEntry))?.entry.budget
            // A budget with one subject always lists its spend, zero included; one that counts each subject lists none until it is used.
            const unused = budget !== undefined && (budget.enabled === false || (budget.scope !== 'installation' && budget.subject === undefined))
            if (unused) return undefined

            return `retro.budgetId names ${id}, whose spend could not be read, so the retro did not spend. Check \`notre budgets show ${id}\`, or clear retro.budgetId.`
          }
          if (tightest.state !== 'exhausted' && tightest.remaining > 0) return undefined

          return `the loop’s budget ${id} has ${tightest.spent} of ${tightest.limit} ${tightest.metric} left this ${tightest.window}: raise it with \`notre budgets set ${id} --limit <n>\`, or point retro.budgetId at another budget.`
        })

      /** A trigger fires this. Every path — including each skip — writes the row that says what happened and why. */
      const retro = (_input: typeof improveRetro.input.Type) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const record = (input: {
            readonly outcome: Retro['outcome']
            readonly reason: string | null
            readonly proposals: number
            readonly model: string | null
          }) =>
            Effect.gen(function* () {
              const row: Retro = {
                id: WallClock.randomId(),
                at: now,
                outcome: input.outcome,
                reason: input.reason === null ? null : input.reason.slice(0, 500),
                proposals: input.proposals,
                model: input.model,
              }
              yield* store.putRetro(row)

              return row
            })
          const skip = (reason: string) => record({ outcome: 'skipped', reason, proposals: 0, model: null })
          if (retroOptions?.enabled !== true)
            return yield* skip(
              'the loop runs on a trigger only when retro.enabled is set, because a fire spends tokens: set plugins.builtin.self-improve.config.retro.enabled, or run `notre improve review` for one review by hand.',
            )
          const lastRun = yield* store.newestRetro('ran')
          if (lastRun !== undefined && now - lastRun.at < cooldownMillis)
            return yield* skip(
              `the last retro ran ${Math.floor((now - lastRun.at) / 60_000)} minute(s) ago and retro.cooldownMinutes is ${retroOptions?.cooldownMinutes ?? 60}, so this fire spends nothing.`,
            )
          const events = (yield* store.signals({ since: lastRun?.at, recurringOnly: false, limit: 1, thresholds })).events
          if (events < minEvents)
            return yield* skip(`${events} new friction event(s) since the last retro and review.minEvents is ${minEvents}, so this fire spends nothing.`)
          if (retroOptions?.budgetId !== undefined) {
            const ceiling = yield* ceilingOf(retroOptions.budgetId)
            if (ceiling !== undefined) return yield* skip(ceiling)
          }
          const reviewed = yield* invoke(improveReview, {})
          return yield* record({ outcome: 'ran', reason: null, proposals: reviewed.proposals.length, model: reviewed.model })
        }).pipe(Effect.withSpan('self-improve retro'))

      const openProposal = (store: Store, id: string) =>
        Effect.gen(function* () {
          const proposal = yield* store.proposal(id)
          if (proposal === undefined)
            return yield* new ProposalNotFound({ id, hint: 'list proposals with improve.proposals (status: "all") and use one of their ids' })
          if (proposal.status !== 'open')
            return yield* new ProposalNotOpen({
              id,
              status: proposal.status,
              hint: 'only open proposals change; run improve.review to refresh proposals from new evidence',
            })

          return proposal
        })

      const apply = (id: string) =>
        Effect.gen(function* () {
          const proposal = yield* openProposal(store, id)
          if (proposal.proof === undefined || proposal.proof === null)
            return yield* new ProposalRejected({
              id,
              message: 'this proposal carries no proof, so nothing says the change would help.',
              hint: 'run improve.review to refresh it with its target’s before/after proof; a proposal without one is never applied.',
            })
          const now = yield* Clock.currentTimeMillis
          if (proposal.patch === null) {
            const accepted: Proposal = {
              ...proposal,
              status: 'accepted',
              resolution: `accepted as tracked work (${proposal.target}); it has no patch, so implement it by hand and prove it with \`${proposal.proof.after}\``,
              updatedAt: now,
            }
            yield* store.putProposal(accepted)
            return accepted
          }
          const written = yield* invoke(fsApplyPatch, { patch: proposal.patch }).pipe(
            Effect.catch((error): Effect.Effect<never, ProposalApplyFailed | ApprovalRequired | OperationDenied> =>
              error._tag === 'ApprovalRequired' || error._tag === 'OperationDenied'
                ? Effect.fail(error)
                : Effect.fail(
                    new ProposalApplyFailed({
                      id,
                      message: `the patch could not be applied: ${errorTagOf(error)}: ${Friction.excerptOf(errorTextOf(error))}`,
                      hint: 'nothing was written; load tools-core if fs.applyPatch is missing, or dismiss this proposal and apply the change by hand',
                    }),
                  ),
            ),
          )
          const paths = written.changes.map(change => change.path)
          const where = Option.isNone(workspace) ? '' : ` in ${workspace.value.root}`
          const applied: Proposal = {
            ...proposal,
            status: 'applied',
            resolution: `wrote ${paths.join(', ')}${where}; \`jj diff\` shows it and \`jj restore ${paths.join(' ')}\` reverses it`,
            updatedAt: now,
          }
          yield* store.putProposal(applied)

          return applied
        })

      /** `memory.note` is a plugin seam, not a dependency: the verdict is recorded even when the memory plugin is absent. */
      const noteVerdict = (proposal: Proposal, input: typeof improveVerdict.input.Type) =>
        Effect.gen(function* () {
          const text = `self-improve: ${input.verdict} on ${proposal.key} (${proposal.target})${input.note === undefined ? '' : ` — ${input.note}`}; proposal ${proposal.id}.`
          const kernel = yield* Kernel
          const recorded = yield* Effect.result(
            kernel.invokeEncoded('memory.note', { scope: 'project', kind: 'feedback', text, tags: ['self-improve', proposal.target] }),
          )

          if (recorded._tag === 'Success') return []
          const failure = recorded.failure
          if (failure._tag === 'ResolutionError' && failure.kind === 'UnknownOperation')
            return ['the memory plugin is not loaded, so the verdict was recorded without a note']
          return [
            `the memory note failed (${errorTagOf(failure)}); the verdict was recorded. Check that memory.note works: ${Friction.excerptOf(errorTextOf(failure))}`,
          ]
        })

      const verdict = (verdictInput: typeof improveVerdict.input.Type) =>
        Effect.gen(function* () {
          const proposal = yield* store.proposal(verdictInput.id)
          if (proposal === undefined)
            return yield* new ProposalNotFound({
              id: verdictInput.id,
              hint: 'list proposals with improve.proposals (status: "all") and use one of their ids',
            })
          if (proposal.status !== 'applied' && proposal.status !== 'accepted')
            return yield* new ProposalNotOpen({
              id: proposal.id,
              status: proposal.status,
              hint: 'a verdict says what a landed proposal did: apply or accept it first, or dismiss it instead',
            })
          const now = yield* Clock.currentTimeMillis
          const recorded: Proposal = {
            ...proposal,
            verdict: verdictInput.verdict,
            resolution: `${proposal.resolution === null ? '' : `${proposal.resolution}; `}verdict ${verdictInput.verdict}${verdictInput.note === undefined ? '' : `: ${verdictInput.note}`}`,
            updatedAt: now,
          }
          yield* store.putProposal(recorded)
          const warnings = yield* noteVerdict(recorded, verdictInput)

          return { proposal: recorded, warnings }
        }).pipe(Effect.withSpan('self-improve verdict'))

      const dismiss = (dismissInput: typeof improveDismiss.input.Type) =>
        Effect.gen(function* () {
          const proposal = yield* openProposal(store, dismissInput.id)
          const dismissed: Proposal = { ...proposal, status: 'dismissed', resolution: dismissInput.reason, updatedAt: yield* Clock.currentTimeMillis }
          yield* store.putProposal(dismissed)

          return dismissed
        })

      return [
        whenLoaded(exposures),
        DecisionCallers.declare({
          plugin: 'self-improve',
          callers: [
            {
              id: 'signal',
              question: 'Does this session really show the pattern the classifier fired on?',
              setting: 'self-improve.signalAdvice',
              active: options.signalAdvice === 'decide',
            },
          ],
        }),
        ...collectorContributions,
        contributeUi({ plugin: 'self-improve', entries: [improvePanel] }),
        contribute(improveRecord).impl({
          name: 'sqlite',
          strength: 'default',
          run: recordInput =>
            record({
              kind: recordInput.kind,
              key: recordInput.key,
              excerpt: recordInput.excerpt,
              operationId: recordInput.operationId ?? null,
              durationMs: recordInput.durationMs ?? null,
              observation: recordInput.observation,
              runId: recordInput.runId,
            }),
        }),
        contribute(improveSignals).impl({
          name: 'sqlite',
          strength: 'default',
          run: query => frictionReport({ kind: query.kind, since: query.since, recurringOnly: query.recurring === true, limit: query.limit ?? 20, thresholds }),
        }),
        contribute(improvePatterns).impl({
          name: 'sqlite',
          strength: 'default',
          run: query =>
            Effect.gen(function* () {
              yield* requirePerson

              return { patterns: yield* store.patterns({ kind: query.kind, since: query.since, limit: query.limit ?? 20 }) }
            }),
        }),
        contribute(improveReview).impl({ name: 'rules', strength: 'default', run: runReview }),
        contribute(improveRetro).impl({ name: 'rules', strength: 'default', run: retro }),
        contribute(improveRetros).impl({
          name: 'sqlite',
          strength: 'default',
          run: query => Effect.map(store.retros({ limit: query.limit ?? 20 }), retros => ({ retros })),
        }),
        contribute(improveProposals).impl({
          name: 'sqlite',
          strength: 'default',
          run: query => Effect.map(store.proposals({ status: query.status ?? 'open', limit: query.limit ?? 50 }), proposals => ({ proposals })),
        }),
        contribute(improveApply).impl({ name: 'fs-apply-patch', strength: 'default', run: applyInput => apply(applyInput.id) }),
        contribute(improveDismiss).impl({ name: 'sqlite', strength: 'default', run: dismiss }),
        contribute(improveVerdict).impl({ name: 'sqlite', strength: 'default', run: verdict }),
      ]
    }),
  })

/** Collectors on, model review off. */
export const selfImprovePlugin = makeSelfImprovePlugin()
