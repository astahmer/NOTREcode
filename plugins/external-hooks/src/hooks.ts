import { type Contribution, contributeEach, type EachContribution, Verdict } from '@notrecode/kernel/contribution'
import { OperationDenied } from '@notrecode/kernel/errors'
import { CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { Kernel, OnlyJudged } from '@notrecode/kernel/kernel-service'
import { type AnyOperation } from '@notrecode/kernel/operation'
import { agentStopCheck, ToolFeedback } from '@notrecode/agent-loop/seams'
import { Clock, Effect, Option, Schema } from 'effect'
import { ClaudeHooks, type HookEvent } from './format.ts'
import type { HookRun } from './runner.ts'

/** One handler that runs: from a file or a composition block, with its approval already checked. */
export interface ActiveHook {
  readonly id: string
  readonly event: HookEvent
  readonly matcher: string
  readonly command: string
  readonly timeoutMs: number
  /** `PostToolUse` only: observe (fire and forget) instead of finalize. */
  readonly async: boolean
  /** `block`: a crash or timeout refuses the call instead of letting it through (Codex `onFailure: block`). */
  readonly onFailure: 'continue' | 'block'
  readonly source: string
}

export interface HistoryEntry {
  readonly at: number
  readonly hook: string
  readonly event: HookEvent
  readonly operation: string
  readonly exitCode: number | null
  readonly outcome: 'allow' | 'deny' | 'ask' | 'rewrite' | 'ran' | 'error'
  readonly reason?: string
  readonly correlationId: string
}

/** What the contributions need from the plugin: the runner, the project directory, the history and the rewrite cache. */
export interface HookRuntime {
  readonly run: (hook: ActiveHook, payload: Schema.Json) => Effect.Effect<HookRun>
  readonly cwd: string
  readonly participants: 'agents' | 'all'
  readonly record: (entry: HistoryEntry) => Effect.Effect<void>
  readonly rewrites: RewriteCache
}

/** Bounded map from `(hook, call, input)` to a `PreToolUse` hook's `updatedInput`, so admit runs the hook once and prepare applies it. */
interface RewriteCache {
  readonly get: (key: string) => Rewrite | undefined
  readonly set: (key: string, value: Rewrite) => void
}

type Rewrite = { readonly _tag: 'Rewrite'; readonly input: Readonly<Record<string, Schema.Json>> } | { readonly _tag: 'Admitted' }

const makeRewriteCache = (capacity = 256): RewriteCache => {
  const entries = new Map<string, Rewrite>()
  return {
    get: key => entries.get(key),
    set: (key, value) => {
      entries.delete(key)
      entries.set(key, value)
      const oldest = entries.keys().next()
      if (entries.size > capacity && oldest.done !== true) entries.delete(oldest.value)
    },
  }
}

const toJson = Schema.decodeUnknownOption(Schema.Json)

/** An operation's value in its JSON form (dates as ISO strings…), as a hook reading stdin expects. */
const encodedOf = <Value>(schema: Schema.Codec<Value, unknown>, value: Value): Effect.Effect<Schema.Json> =>
  Schema.encodeUnknownEffect(Schema.toCodecJson(schema))(value).pipe(
    Effect.map(encoded => Option.getOrElse(toJson(encoded), (): Schema.Json => null)),
    Effect.orElseSucceed((): Schema.Json => null),
  )

const basePayload = (invocation: Invocation, cwd: string, event: HookEvent) => ({
  session_id: invocation.scope['thread'] ?? invocation.correlationId,
  transcript_path: '',
  cwd,
  hook_event_name: event,
  permission_mode: 'default',
  ...(invocation.participant.kind === 'agent' ? { agent_type: invocation.participant.id } : {}),
})

const reasonOf = (run: HookRun, fallback: string) => run.stderr.trim().slice(0, 2_000) || fallback

const failureOf = (run: HookRun) => run.failure ?? (run.timedOut ? 'timed out' : `exit ${run.exitCode}: ${reasonOf(run, '')}`)

/** The refusal of a fail-closed hook that crashed: which hook, why, and the three ways out. */
const failedClosed = (hook: ActiveHook, run: HookRun) =>
  `hook ${hook.id} (${hook.source}) failed (${failureOf(run)}) and has onFailure: block, so the call is refused. Fix the hook command, set its onFailure to "continue", or notre hooks revoke ${hook.id}.`

/** What a `PreToolUse` hook decided, the history outcome it records, and why. */
interface PreToolUseVerdict {
  readonly verdict: Verdict
  readonly outcome: HistoryEntry['outcome']
  readonly reason?: string
}

/** Claude Code's `PreToolUse` contract → a verdict, and the rewritten input when the hook returns `updatedInput`. */
const preToolUseVerdict = (hook: ActiveHook, run: HookRun): PreToolUseVerdict => {
  if (run.exitCode === 2) {
    const reason = reasonOf(run, `blocked by hook ${hook.id}`)
    return { verdict: Verdict.deny(reason), outcome: 'deny', reason }
  }
  if (run.exitCode !== 0) {
    if (hook.onFailure === 'block') {
      const reason = failedClosed(hook, run)
      return { verdict: Verdict.deny(reason), outcome: 'deny', reason }
    }
    return { verdict: Verdict.allow, outcome: 'error', reason: failureOf(run) }
  }
  if (Option.isNone(run.output)) return { verdict: Verdict.allow, outcome: 'allow' }
  const output = run.output.value
  const specific = output.hookSpecificOutput
  const reason = specific?.permissionDecisionReason ?? output.reason ?? output.stopReason ?? `hook ${hook.id}`
  if (specific?.permissionDecision === 'deny' || output.decision === 'block' || output.continue === false)
    return { verdict: Verdict.deny(reason), outcome: 'deny', reason }
  if (specific?.permissionDecision === 'ask') return { verdict: Verdict.ask(reason), outcome: 'ask', reason }
  return { verdict: Verdict.allow, outcome: specific?.updatedInput === undefined ? 'allow' : 'rewrite' }
}

const keyOf = (hook: ActiveHook, invocation: Invocation, encoded: Schema.Json) => `${hook.id}|${invocation.correlationId}|${JSON.stringify(encoded)}`

/** `PreToolUse` → an `admit` that runs the hook and a `prepare` that applies its `updatedInput` (without running it twice). */
const preToolUse = (hook: ActiveHook, runtime: HookRuntime): ReadonlyArray<EachContribution> => {
  const participant = runtime.participants === 'agents' ? { match: { participant: 'agent' as const } } : {}
  const guard = (operation: AnyOperation) => (input: (typeof operation)['input']['Type']) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const encoded = yield* encodedOf(operation.input, input)
      const key = keyOf(hook, invocation, encoded)
      if (runtime.rewrites.get(key)?._tag === 'Admitted') return Verdict.allow
      const run = yield* runtime.run(hook, {
        ...basePayload(invocation, runtime.cwd, 'PreToolUse'),
        tool_name: ClaudeHooks.toolNameOf(operation.id),
        tool_input: ClaudeHooks.toClaudeInput(operation.id, encoded),
        tool_use_id: invocation.correlationId,
      })
      const decided = preToolUseVerdict(hook, run)
      const updated = Option.getOrUndefined(run.output)?.hookSpecificOutput?.updatedInput
      const wanted = updated === undefined ? encoded : ClaudeHooks.fromClaudeInput(operation.id, encoded, updated)
      const changes = decided.verdict._tag === 'Allow' && updated !== undefined
      // The call is only set up for later, so the rewrite would reach nothing: refused, with the call the hook wants.
      const unapplied = changes && (yield* OnlyJudged) && JSON.stringify(wanted) !== JSON.stringify(encoded)
      const reason = unapplied ? `hook ${hook.id} changes this call to ${JSON.stringify(wanted)}. Use that instead` : decided.reason
      if (changes && !unapplied) runtime.rewrites.set(key, { _tag: 'Rewrite', input: updated })
      yield* runtime.record({
        at: yield* Clock.currentTimeMillis,
        hook: hook.id,
        event: 'PreToolUse',
        operation: operation.id,
        exitCode: run.exitCode,
        outcome: unapplied ? 'deny' : decided.outcome,
        correlationId: invocation.correlationId,
        ...(reason === undefined ? {} : { reason }),
      })
      if (decided.outcome === 'error') yield* Effect.logWarning(`hook ${hook.id} (${hook.source}) failed and did not block: ${decided.reason ?? ''}`)

      return unapplied ? Verdict.deny(reason ?? '') : decided.verdict
    })
  const rewrite = (operation: AnyOperation) => (input: (typeof operation)['input']['Type']) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const encoded = yield* encodedOf(operation.input, input)
      const cached = runtime.rewrites.get(keyOf(hook, invocation, encoded))
      if (cached?._tag !== 'Rewrite') return input
      const next = ClaudeHooks.fromClaudeInput(operation.id, encoded, cached.input)
      const decoded = yield* Schema.decodeUnknownEffect(Schema.toCodecJson(operation.input))(next).pipe(Effect.option)
      if (Option.isNone(decoded)) {
        yield* Effect.logWarning(`hook ${hook.id} returned an updatedInput ${operation.id} does not accept; the call keeps its input`)
        return input
      }

      // The guard re-runs on the rewritten input (admit after prepare); mark it admitted so the hook does not run again.
      runtime.rewrites.set(keyOf(hook, invocation, next), { _tag: 'Admitted' })
      return decoded.value
    })
  return [
    contributeEach({
      select: operation => ClaudeHooks.matcherSelects(hook.matcher, operation.id),
      build: (operation): Contribution['spec'] => ({ phase: 'admit', name: `${hook.id}-pre`, ...participant, guard: guard(operation) }),
    }),
    contributeEach({
      select: operation => ClaudeHooks.matcherSelects(hook.matcher, operation.id),
      build: (operation): Contribution['spec'] => ({ phase: 'prepare', name: `${hook.id}-rewrite`, band: 'policy', ...participant, map: rewrite(operation) }),
    }),
  ]
}

/** `PostToolUse` → a `finalize` that waits for the hook (or an `observe` when the handler is `async`); the result is never changed. */
const postToolUse = (hook: ActiveHook, runtime: HookRuntime): ReadonlyArray<EachContribution> => {
  const participant = runtime.participants === 'agents' ? { match: { participant: 'agent' as const } } : {}
  const runAfter = (operation: AnyOperation, input: (typeof operation)['input']['Type'], output: (typeof operation)['output']['Type']) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const encodedInput = yield* encodedOf(operation.input, input)
      const run = yield* runtime.run(hook, {
        ...basePayload(invocation, runtime.cwd, 'PostToolUse'),
        tool_name: ClaudeHooks.toolNameOf(operation.id),
        tool_input: ClaudeHooks.toClaudeInput(operation.id, encodedInput),
        tool_response: yield* encodedOf(operation.output, output),
        tool_use_id: invocation.correlationId,
      })
      const blocked = run.exitCode === 2 || Option.getOrUndefined(run.output)?.decision === 'block'
      const reason = blocked ? (Option.getOrUndefined(run.output)?.reason ?? reasonOf(run, 'blocked')) : undefined
      yield* runtime.record({
        at: yield* Clock.currentTimeMillis,
        hook: hook.id,
        event: 'PostToolUse',
        operation: operation.id,
        exitCode: run.exitCode,
        outcome: run.exitCode === 0 || run.exitCode === 2 ? (blocked ? 'deny' : 'ran') : 'error',
        correlationId: invocation.correlationId,
        ...(reason === undefined ? {} : { reason }),
      })
      // Inside an agent's tool call the agent loop puts these in the tool result, as Claude Code shows them to the model.
      const feedback = yield* ToolFeedback
      const source = `PostToolUse hook ${hook.id}`
      if (reason !== undefined) yield* feedback.add({ source, kind: 'block', text: reason })
      const context = run.exitCode === 0 ? Option.getOrUndefined(run.output)?.hookSpecificOutput?.additionalContext : undefined
      if (context !== undefined && context !== '') yield* feedback.add({ source, kind: 'context', text: context })
    })
  return [
    contributeEach({
      select: operation => ClaudeHooks.matcherSelects(hook.matcher, operation.id),
      build: (operation): Contribution['spec'] =>
        hook.async
          ? {
              phase: 'observe',
              name: `${hook.id}-post`,
              ...participant,
              tap: event => (event._tag === 'Succeeded' ? runAfter(operation, event.input, event.output) : Effect.void),
            }
          : {
              phase: 'finalize',
              name: `${hook.id}-post`,
              band: 'outermost',
              ...participant,
              map: (output, input) => Effect.as(runAfter(operation, input, output), output),
            },
    }),
  ]
}

const PromptInput = Schema.Struct({
  thread: Schema.String,
  parts: Schema.Array(Schema.Struct({ _tag: Schema.String, text: Schema.optionalKey(Schema.String) })),
})
const decodePrompt = Schema.decodeUnknownOption(PromptInput)

/**
 * `UserPromptSubmit` → a `prepare` on `messages.send` from a person: exit 2 refuses the message (stderr is the reason);
 * stdout, or `additionalContext`, is appended to the message as a text part, as Claude Code adds it to the prompt.
 */
const userPromptSubmit = (hook: ActiveHook, runtime: HookRuntime): ReadonlyArray<EachContribution> => [
  contributeEach({
    select: operation => operation.id === 'messages.send',
    build: (): Contribution['spec'] => ({
      phase: 'prepare',
      name: `${hook.id}-prompt`,
      band: 'policy',
      match: { participant: 'human' },
      map: input =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const message = Option.getOrUndefined(decodePrompt(input))
          if (message === undefined) return input
          const prompt = message.parts.flatMap(part => (part.text === undefined ? [] : [part.text])).join('\n')
          const run = yield* runtime.run(hook, { ...basePayload(invocation, runtime.cwd, 'UserPromptSubmit'), session_id: message.thread, prompt })
          const output = Option.getOrUndefined(run.output)
          const crashedClosed = run.exitCode !== 0 && run.exitCode !== 2 && hook.onFailure === 'block'
          const blocked = crashedClosed || run.exitCode === 2 || output?.decision === 'block' || output?.continue === false
          const reason = crashedClosed
            ? failedClosed(hook, run)
            : blocked
              ? (output?.reason ?? output?.stopReason ?? reasonOf(run, `blocked by hook ${hook.id}`))
              : undefined
          yield* runtime.record({
            at: yield* Clock.currentTimeMillis,
            hook: hook.id,
            event: 'UserPromptSubmit',
            operation: 'messages.send',
            exitCode: run.exitCode,
            outcome: blocked ? 'deny' : run.exitCode === 0 ? 'ran' : 'error',
            correlationId: invocation.correlationId,
            ...(reason === undefined ? {} : { reason }),
          })
          if (blocked)
            return yield* new OperationDenied({
              operationId: 'messages.send',
              reason: reason ?? 'blocked',
              by: `external-hooks/${hook.id}-prompt`,
              hint: `The UserPromptSubmit hook ${hook.id} (${hook.source}) refused the message; change the message, or notre hooks revoke ${hook.id}.`,
            })

          const context = run.exitCode === 0 ? (output?.hookSpecificOutput?.additionalContext ?? (output === undefined ? run.stdout.trim() : '')) : ''
          // The input is the operation's own (erased at the registry); its parts are kept whole, only a text part is added.
          return context === '' ? input : { ...input, parts: [...input.parts, { _tag: 'Text', text: context }] }
        }),
    }),
  }),
]

const decodeAncestry = Schema.decodeUnknownOption(
  Schema.Struct({ ancestors: Schema.Array(Schema.Struct({ threadId: Schema.String, kind: Schema.String })), complete: Schema.Boolean }),
)

/** Whether a turn's thread is a delegated subagent: its nearest parent edge is `delegation` (`threads.ancestry`). */
const isDelegatedChild = Effect.fn('delegated child check')(function* (threadId: string) {
  const kernel = yield* Kernel
  const ancestry = yield* kernel.invokeEncoded('threads.ancestry', { threadId }).pipe(
    Effect.map(output => Option.getOrUndefined(decodeAncestry(output))),
    Effect.orElseSucceed(() => undefined),
  )

  return ancestry?.ancestors[0]?.kind === 'delegation'
})

/**
 * `Stop` and `SubagentStop` → a `finalize` on `agent.stopCheck`, asked when an agent turn is about to stop: exit 2 or
 * `decision: "block"` keeps the turn going with the reason (stderr, or `reason`) as the next input; the agent loop bounds
 * how often. `SubagentStop` is for a delegated child thread (`threads.ancestry`), `Stop` for every other turn.
 */
const stop = (hook: ActiveHook, runtime: HookRuntime): ReadonlyArray<EachContribution> => [
  contributeEach({
    select: operation => operation.id === agentStopCheck.id,
    build: (): Contribution['spec'] => ({
      phase: 'finalize',
      name: `${hook.id}-${hook.event === 'SubagentStop' ? 'subagent-stop' : 'stop'}`,
      map: (output, input) =>
        Effect.gen(function* () {
          const check = Option.getOrUndefined(decodeStopCheck(input))
          const answer = Option.getOrUndefined(decodeStopAnswer(output))
          if (check === undefined || answer === undefined || answer.continue) return output
          const child = yield* isDelegatedChild(check.threadId)
          if ((hook.event === 'SubagentStop') !== child) return output
          if (hook.event === 'SubagentStop' && !ClaudeHooks.matchesName(hook.matcher, check.agent)) return output
          const invocation = yield* CurrentInvocation
          const run = yield* runtime.run(hook, {
            ...basePayload(invocation, runtime.cwd, hook.event),
            session_id: check.threadId,
            stop_hook_active: check.stopHookActive,
            ...(hook.event === 'SubagentStop' ? { agent_id: check.threadId, agent_type: check.agent, agent_transcript_path: '' } : {}),
          })
          const hookOutput = Option.getOrUndefined(run.output)
          const blocked = run.exitCode === 2 || (run.exitCode === 0 && hookOutput?.decision === 'block')
          const reason = blocked ? (hookOutput?.reason ?? reasonOf(run, `the ${hook.event} hook ${hook.id} asked to continue`)) : undefined
          yield* runtime.record({
            at: yield* Clock.currentTimeMillis,
            hook: hook.id,
            event: hook.event,
            operation: agentStopCheck.id,
            exitCode: run.exitCode,
            outcome: blocked ? 'deny' : run.exitCode === 0 ? 'ran' : 'error',
            correlationId: invocation.correlationId,
            ...(reason === undefined ? {} : { reason }),
          })

          return reason === undefined ? output : { continue: true, reason }
        }),
    }),
  }),
]

const decodeStopCheck = Schema.decodeUnknownOption(Schema.Struct({ threadId: Schema.String, agent: Schema.String, stopHookActive: Schema.Boolean }))
const decodeStopAnswer = Schema.decodeUnknownOption(Schema.Struct({ continue: Schema.Boolean }))
const decodeJsonRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

/** An operation's value as a JSON record, for a hook that reads named fields of it. */
const recordOf = (encoded: Schema.Json): Readonly<Record<string, Schema.Json>> => Option.getOrUndefined(decodeJsonRecord(encoded)) ?? {}

/** What a lifecycle event's stdin JSON is built from: the call, its encoded input and its encoded output. */
interface LifecycleParts {
  readonly invocation: Invocation
  readonly cwd: string
  readonly input: Readonly<Record<string, Schema.Json>>
  readonly output: Readonly<Record<string, Schema.Json>>
}

/** One Claude Code event with a notrecode seam: which operation it watches, and the stdin JSON it gets. */
interface LifecycleSpec {
  readonly operationId: string
  /** The contribution's role: `external-hooks/<id>-<suffix>`, as `explain` names it. */
  readonly suffix: string
  /** The event's stdin JSON, or `null` when this call is not one the event reports (an unchanged compaction). */
  readonly payload: (parts: LifecycleParts) => Schema.Json | null
}

/**
 * `SessionStart` (a new thread), `SessionEnd` (an archived thread) and `PostCompact` (a compaction that changed
 * something) → observers: they run after the fact and change nothing, as those events cannot block in Claude Code.
 */
const lifecycle = (hook: ActiveHook, runtime: HookRuntime, spec: LifecycleSpec): ReadonlyArray<EachContribution> => [
  contributeEach({
    select: operation => operation.id === spec.operationId,
    build: (operation): Contribution['spec'] => ({
      phase: 'observe',
      name: `${hook.id}-${spec.suffix}`,
      tap: event =>
        event._tag !== 'Succeeded'
          ? Effect.void
          : Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const payload = spec.payload({
                invocation,
                cwd: runtime.cwd,
                input: recordOf(yield* encodedOf(operation.input, event.input)),
                output: recordOf(yield* encodedOf(operation.output, event.output)),
              })
              if (payload === null) return
              const run = yield* runtime.run(hook, payload)
              yield* runtime.record({
                at: yield* Clock.currentTimeMillis,
                hook: hook.id,
                event: hook.event,
                operation: operation.id,
                exitCode: run.exitCode,
                outcome: run.exitCode === 0 ? 'ran' : 'error',
                correlationId: invocation.correlationId,
              })
            }),
    }),
  }),
]

const stringIn = (record: Readonly<Record<string, Schema.Json>>, key: string) => {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

/** `SessionStart` → an observer on the new thread, `session_id` the thread it created. */
const sessionStart = (hook: ActiveHook, runtime: HookRuntime) =>
  lifecycle(hook, runtime, {
    operationId: 'threads.create',
    suffix: 'start',
    payload: ({ invocation, cwd, output }) => {
      const base = basePayload(invocation, cwd, 'SessionStart')
      const thread = stringIn(output, 'id') ?? invocation.scope['thread']
      return { ...base, source: 'startup', session_id: thread ?? base.session_id }
    },
  })

/** `SessionEnd` → an observer on the archived thread, `session_id` the archived thread's id. */
const sessionEnd = (hook: ActiveHook, runtime: HookRuntime) =>
  lifecycle(hook, runtime, {
    operationId: 'threads.archive',
    suffix: 'end',
    payload: ({ invocation, cwd, output }) => {
      const base = basePayload(invocation, cwd, 'SessionEnd')
      return { ...base, reason: 'other', session_id: stringIn(output, 'id') ?? base.session_id }
    },
  })

/** `PostCompact` → an observer on a compaction that changed something; a no-op compaction is not a compact. */
const postCompact = (hook: ActiveHook, runtime: HookRuntime) =>
  lifecycle(hook, runtime, {
    operationId: 'context.compact',
    suffix: 'compacted',
    payload: ({ invocation, cwd, input, output }) => {
      if (output['compacted'] !== true) return null
      return {
        ...basePayload(invocation, cwd, 'PostCompact'),
        trigger: input['force'] === true ? 'manual' : 'auto',
        session_id: stringIn(input, 'threadId') ?? invocation.scope['thread'] ?? invocation.correlationId,
      }
    },
  })

/**
 * `PreCompact` → an `around` on `context.compact`, before the compaction runs: the hook reads `trigger` (`manual` when
 * `force`, else `auto`) and `custom_instructions: null`. Exit 2, `decision: "block"` or `continue: false` skips the
 * compaction and answers an unchanged result with the hook's reason as its `refusal`.
 */
const preCompact = (hook: ActiveHook, runtime: HookRuntime): ReadonlyArray<EachContribution> => [
  contributeEach({
    select: operation => operation.id === 'context.compact',
    build: (operation): Contribution['spec'] => ({
      phase: 'around',
      name: `${hook.id}-precompact`,
      band: 'policy',
      wrap: next => input => {
        const onward = () => {
          const result = next(input)
          return Effect.isEffect(result) ? result : Effect.die('context.compact is a unary operation, not a stream')
        }
        return Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const fields = recordOf(yield* encodedOf(operation.input, input))
          const trigger = fields['force'] === true ? 'manual' : 'auto'
          if (!ClaudeHooks.matchesName(hook.matcher, trigger)) return yield* onward()
          const run = yield* runtime.run(hook, {
            ...basePayload(invocation, runtime.cwd, 'PreCompact'),
            trigger,
            custom_instructions: null,
            session_id: stringIn(fields, 'threadId') ?? invocation.scope['thread'] ?? invocation.correlationId,
          })
          const hookOutput = Option.getOrUndefined(run.output)
          const crashedClosed = run.exitCode !== 0 && run.exitCode !== 2 && hook.onFailure === 'block'
          const blocked = crashedClosed || run.exitCode === 2 || hookOutput?.decision === 'block' || hookOutput?.continue === false
          const reason = crashedClosed
            ? failedClosed(hook, run)
            : blocked
              ? (hookOutput?.reason ?? hookOutput?.stopReason ?? reasonOf(run, `the PreCompact hook ${hook.id} blocked compaction`))
              : undefined
          yield* runtime.record({
            at: yield* Clock.currentTimeMillis,
            hook: hook.id,
            event: 'PreCompact',
            operation: 'context.compact',
            exitCode: run.exitCode,
            outcome: blocked ? 'deny' : run.exitCode === 0 ? 'ran' : 'error',
            correlationId: invocation.correlationId,
            ...(reason === undefined ? {} : { reason }),
          })
          if (!blocked) return yield* onward()
          const tokens = typeof fields['measuredTokens'] === 'number' ? fields['measuredTokens'] : 0

          return {
            compacted: false,
            pruned: [],
            summarizedThrough: null,
            tokensBefore: tokens,
            tokensAfter: tokens,
            markerSeq: null,
            refusal: reason ?? `compaction blocked by hook ${hook.id}`,
          }
        })
      },
    }),
  }),
]

/** The runs operations whose result or input can announce an approval wait, as the inbox observes them. */
export const approvalWaitOperations: ReadonlyArray<string> = [
  'runs.asked',
  'runs.start',
  'runs.resume',
  'runs.retry',
  'runs.approve',
  'runs.reject',
  'runs.rested',
]

const NotificationRun = Schema.Struct({
  runId: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  state: Schema.String,
  pendingApproval: Schema.NullOr(Schema.Struct({ key: Schema.String, reason: Schema.String })),
})
const decodeNotificationRun = Schema.decodeUnknownOption(NotificationRun)
const decodeNotificationRunWrapped = Schema.decodeUnknownOption(Schema.Struct({ run: NotificationRun }))
const AskedQuestions = Schema.Struct({
  questions: Schema.Array(Schema.Struct({ question: Schema.String })),
  threadId: Schema.optionalKey(Schema.String),
})
const decodeAskedQuestions = Schema.decodeUnknownOption(AskedQuestions)

/**
 * `Notification` → an observer on the waits that need the person: an approval wait (`runs.asked`, or a run operation
 * whose result is `waitingApproval`) is `permission_prompt`, and `questions.ask` starting is `idle_prompt`. The matcher
 * is Claude Code's regular expression over `notification_type`; notifications never block, so the exit code is
 * recorded only.
 */
const notification = (hook: ActiveHook, runtime: HookRuntime): ReadonlyArray<EachContribution> => [
  contributeEach({
    select: operation => operation.id === 'questions.ask' || approvalWaitOperations.includes(operation.id),
    build: (operation): Contribution['spec'] => ({
      phase: 'observe',
      name: `${hook.id}-notify`,
      tap: event =>
        Effect.gen(function* () {
          if (operation.id === 'questions.ask') {
            if (event._tag !== 'Started') return
            const asked = Option.getOrUndefined(decodeAskedQuestions(event.input))
            if (asked === undefined) return
            const invocation = yield* CurrentInvocation
            yield* sendNotification(hook, runtime, invocation, {
              operation: 'questions.ask',
              type: 'idle_prompt',
              title: 'Question waiting',
              message: asked.questions.map(question => question.question).join('; ') || 'An agent asked a question and waits for your answer.',
              sessionId: asked.threadId ?? invocation.scope['thread'],
            })
            return
          }
          if (event._tag !== 'Succeeded') return
          const run = (() => {
            switch (operation.id) {
              case 'runs.asked':
                return Option.getOrUndefined(decodeNotificationRun(event.input))
              case 'runs.rested':
                return Option.getOrUndefined(decodeNotificationRunWrapped(event.input))?.run
              case 'runs.approve':
              case 'runs.reject':
                return Option.getOrUndefined(decodeNotificationRunWrapped(event.output))?.run
              default:
                return Option.getOrUndefined(decodeNotificationRun(event.output))
            }
          })()
          if (run === undefined || run.state !== 'waitingApproval' || run.pendingApproval === null) return
          const invocation = yield* CurrentInvocation
          yield* sendNotification(hook, runtime, invocation, {
            operation: operation.id,
            type: 'permission_prompt',
            title: 'Approval needed',
            message: run.pendingApproval.reason,
            sessionId: run.threadId ?? invocation.scope['thread'],
          })
        }),
    }),
  }),
]

/** Runs one `Notification` hook command if its matcher selects the notification type, and records what it did. */
const sendNotification = Effect.fn('notification send')(function* (
  hook: ActiveHook,
  runtime: HookRuntime,
  invocation: Invocation,
  notice: {
    readonly operation: string
    readonly type: 'permission_prompt' | 'idle_prompt'
    readonly title: string
    readonly message: string
    readonly sessionId: string | undefined
  },
) {
  if (!ClaudeHooks.matchesName(hook.matcher, notice.type)) return
  const run = yield* runtime.run(hook, {
    ...basePayload(invocation, runtime.cwd, 'Notification'),
    ...(notice.sessionId === undefined ? {} : { session_id: notice.sessionId }),
    notification_type: notice.type,
    title: notice.title,
    message: notice.message,
  })
  yield* runtime.record({
    at: yield* Clock.currentTimeMillis,
    hook: hook.id,
    event: 'Notification',
    operation: notice.operation,
    exitCode: run.exitCode,
    outcome: run.exitCode === 0 ? 'ran' : 'error',
    correlationId: invocation.correlationId,
  })
})

/** The typed contributions one hook becomes; `explain` lists them as `external-hooks/<id>-<role>`. */
const contributionsOf = (hook: ActiveHook, runtime: HookRuntime): ReadonlyArray<EachContribution> => {
  switch (hook.event) {
    case 'PreToolUse':
      return preToolUse(hook, runtime)
    case 'PostToolUse':
      return postToolUse(hook, runtime)
    case 'UserPromptSubmit':
      return userPromptSubmit(hook, runtime)
    case 'SessionStart':
      return sessionStart(hook, runtime)
    case 'SessionEnd':
      return sessionEnd(hook, runtime)
    case 'Stop':
    case 'SubagentStop':
      return stop(hook, runtime)
    case 'PreCompact':
      return preCompact(hook, runtime)
    case 'PostCompact':
      return postCompact(hook, runtime)
    case 'Notification':
      return notification(hook, runtime)
  }
}

/** The phases a hook takes, as `hooks.list` shows them. */
const phasesOf = (hook: Pick<ActiveHook, 'event' | 'async'>): ReadonlyArray<string> => {
  switch (hook.event) {
    case 'PreToolUse':
      return ['admit', 'prepare']
    case 'PostToolUse':
      return [hook.async ? 'observe' : 'finalize']
    case 'UserPromptSubmit':
      return ['prepare']
    case 'Stop':
    case 'SubagentStop':
      return ['finalize']
    case 'PreCompact':
      return ['around']
    case 'SessionStart':
    case 'SessionEnd':
    case 'PostCompact':
    case 'Notification':
      return ['observe']
  }
}

/** The contributions a hook becomes, the phases they take, and the cache that lets admit and prepare share one run. */
export class HookContributions {
  static readonly of = contributionsOf
  static readonly phasesOf = phasesOf
  static readonly rewriteCache = makeRewriteCache
}
