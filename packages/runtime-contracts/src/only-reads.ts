import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { OperationDef } from '@notrecode/kernel/operation'
import { Effect, Option, Schema } from 'effect'
import { configResolve } from './config-resolve.ts'

/**
 * A thread that only reads: a setting of the thread beside its approval mode, never a mode of its own, because a
 * stricter mode changes the tool texts a CLI sends and so loses the context the thread shares with its parent. Every
 * edge that runs a call for an agent asks here first; it wins over full access, envelopes and remembered approvals. It holds
 * for the threads started from it too, on every level.
 */
const key = 'approvals.onlyReads'

/**
 * A thread in plan mode only reads too, whatever runs its turns. Only the thread's own mode counts: its subagents and its
 * forks have their own, as the page shows them.
 */
const planKey = 'agent-loop.mode'

/** `unknown`: the thread's settings could not be read. It refuses like `held`: a lock that cannot be checked stays shut. */
type OnlyReadsState = 'free' | 'held' | 'unknown'

/** The read of the threads one was made from, nearest first; not `complete` when the way up breaks off. `kind` says how the thread below each of them came from it. */
type AncestryRead = OperationDef<
  { readonly threadId: string },
  {
    readonly ancestors: ReadonlyArray<{ readonly threadId: string; readonly project: string | null; readonly kind: string }>
    readonly complete: boolean
  },
  { readonly _tag: string },
  'query'
>

/** What the lock asks of the plugins that have threads and modes, named by the caller: this library knows none of them. */
interface Threads {
  readonly above: AncestryRead
  /** The operation that switches a thread's mode. Without it no thread is in one. */
  readonly mode: string
  /** What a planning thread may still change, beside running commands that cannot write. */
  readonly planning: ReadonlyArray<string>
}

/** Whether a thread only reads, and the thread that decides it: itself, or one it was started from. */
interface Hold {
  readonly state: OnlyReadsState
  readonly by: string
  /** `plan`: the thread is in plan mode. The setting is named first when both hold it. */
  readonly why: 'setting' | 'plan'
  /** `unknown` because the way up breaks off at a thread nothing is known of, not because a setting is damaged. */
  readonly cut?: true
}

/** The operations the rule treats apart, named by the caller. One that is left out is refused like any other change. */
interface Apart {
  /** Runs a command: its own plugin keeps a held thread's command from writing, or refuses it. */
  readonly sandboxed: string
  /** Runs the operation its input names, so the rule is about that one. */
  readonly forwards: string
  /** Runs a program whose every call passes this check again, so the program itself is not the change. */
  readonly programs?: string
}

const TargetCall = Schema.Struct({ operation: Schema.String, input: Schema.optionalKey(Schema.Json) })
const decodeTarget = Schema.decodeUnknownOption(TargetCall)

// The input is whatever the agent sent; Schema parses it here, before any handler has.
// oxlint-disable-next-line antislop/no-unknown-parameters
const targetOf = (forwards: string, operationId: string, input: unknown): string =>
  operationId === forwards
    ? Option.match(decodeTarget(input), { onNone: () => operationId, onSome: call => targetOf(forwards, call.operation, call.input) })
    : operationId

/** Read as the process, not as the caller: a guest who may not read settings must not find the lock unreadable. */
const reader = { participant: { id: 'only-reads', kind: 'service' as const }, scope: {}, correlationId: 'only-reads' }

/** What the thread's own setting says. `let-write`: a person said so in this thread, not merely nobody said otherwise. */
const ownState = (threadId: string): Effect.Effect<OnlyReadsState | 'let-write', never, Kernel> =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    // Without `config.resolve` (a bare kernel) no thread has settings, so none can be held.
    if (Option.isNone(yield* Effect.option(kernel.operation(configResolve.id)))) return 'free' as const
    const resolved = yield* kernel.invoke(configResolve, { key, threadId }).pipe(withInvocation(reader))
    if (resolved.value === false && resolved.source === 'thread') return 'let-write' as const
    if (resolved.value === null || resolved.value === false) return 'free' as const

    return resolved.value === true ? ('held' as const) : ('unknown' as const)
  }).pipe(
    Effect.catchCause(cause =>
      Effect.as(Effect.logWarning(`${key} of thread ${threadId} could not be read; its changes are refused`, cause), 'unknown' as const),
    ),
  )

/** A copy goes its own way, so a person can let it write while the thread it was copied from only reads. */
const copies = new Set(['fork', 'import'])

/**
 * What the setting says of a thread: its own, else that of any thread above it, read at each call. Nothing is copied
 * down, so a thread below gets back what it had itself once the one above may write again.
 */
const settingOf = (threadId: string, above: AncestryRead): Effect.Effect<Omit<Hold, 'why'>, never, Kernel> =>
  Effect.gen(function* () {
    let own = yield* ownState(threadId)
    if (own === 'held' || own === 'unknown') return { state: own, by: threadId }
    const kernel = yield* Kernel
    const { ancestors, complete } = yield* kernel.invoke(above, { threadId }).pipe(
      withInvocation(reader),
      // A thread nobody recorded has no parents, and neither has any without the threads plugin.
      Effect.catchIf(
        error => error._tag === 'ThreadNotFound' || error._tag === 'ResolutionError',
        () => Effect.succeed({ ancestors: [], complete: true }),
      ),
    )
    for (const parent of ancestors) {
      if (own === 'let-write' && copies.has(parent.kind)) return { state: 'free' as const, by: threadId }
      own = yield* ownState(parent.threadId)
      if (own === 'held' || own === 'unknown') return { state: own, by: parent.threadId }
    }
    // Nobody can say what the threads past the break say, so the stricter answer holds.
    if (!complete) return { state: 'unknown' as const, by: ancestors.at(-1)?.threadId ?? threadId, cut: true as const }

    return { state: 'free' as const, by: threadId }
  }).pipe(
    Effect.catchCause(cause =>
      Effect.as(Effect.logWarning(`the threads above ${threadId} could not be read; its changes are refused`, cause), {
        state: 'unknown' as const,
        by: threadId,
      }),
    ),
  )

/** What the thread's mode says of it. */
const modeOf = (threadId: string, mode: string): Effect.Effect<OnlyReadsState, never, Kernel> =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    // Without the plugin that has modes, or without settings, no thread is in one.
    for (const needed of [mode, configResolve.id]) if (Option.isNone(yield* Effect.option(kernel.operation(needed)))) return 'free' as const
    const { value } = yield* kernel.invoke(configResolve, { key: planKey, threadId }).pipe(withInvocation(reader))
    if (value === null || value === 'build') return 'free' as const

    return value === 'plan' ? ('held' as const) : ('unknown' as const)
  }).pipe(
    Effect.catchCause(cause =>
      Effect.as(Effect.logWarning(`${planKey} of thread ${threadId} could not be read; its changes are refused`, cause), 'unknown' as const),
    ),
  )

/** Whether a thread only reads, read at each call: its setting or one above it says so, or it is in plan mode. */
const holdOf = Effect.fn('only-reads hold')(function* (threadId: string, threads: Threads): Effect.fn.Return<Hold, never, Kernel> {
  const setting = yield* settingOf(threadId, threads.above)
  if (setting.state !== 'free') return { ...setting, why: 'setting' }

  return { state: yield* modeOf(threadId, threads.mode), by: threadId, why: 'plan' }
})

const stateOf = (threadId: string | undefined, threads: Threads): Effect.Effect<OnlyReadsState, never, Kernel> =>
  threadId === undefined ? Effect.succeed('free') : Effect.map(holdOf(threadId, threads), hold => hold.state)

/** What the model reads when it tries a change in plan mode. */
const planRefusal = (operationId: string) =>
  `plan mode only reads, so ${operationId} was not run. Describe this change in your plan instead; the person approves the plan (agent.plan.approve, or /plan off) to switch to build mode and carry it out.`

const reasonOf = (options: { readonly hold: Hold; readonly threadId: string; readonly operationId: string }) => {
  const { by, state, why } = options.hold
  if (why === 'plan')
    return state === 'held'
      ? planRefusal(options.operationId)
      : `the mode of this thread could not be read, so ${options.operationId} was not run: the thread may be in plan mode. Ask the person to check \`notre config get ${planKey} --thread ${by}\`.`
  const inherited = by !== options.threadId
  if (state === 'held')
    return `this thread only reads${inherited ? `, because thread ${by} above it does` : ''}, so ${options.operationId} was not run. Answer with what you found, or say what you would change; only a person can let this thread write (\`notre config set ${key} false --thread ${by}\`).`

  if (options.hold.cut === true)
    return `nothing is known any more of thread ${by} above this one, so ${options.operationId} was not run: that thread may be one that only reads. Ask the person to put this thread below another one (\`notre ops run threads.link '{"threadId":"${options.threadId}","parentId":"<thread>","kind":"subagent"}'\`).`

  return `the settings of ${inherited ? `thread ${by}, above this one,` : 'this thread'} could not be read, so ${options.operationId} was not run: the thread may be one that only reads. Ask the person to check \`notre config get ${key} --thread ${by}\`.`
}

/** Why the thread refuses this call, or `undefined` when it may run. Reads run; a call nobody can classify does not. */
const refusal = Effect.fn('only-reads check')(function* (call: {
  readonly threadId: string | undefined
  readonly operationId: string
  readonly input: unknown
  readonly apart: Apart
  readonly threads: Threads
}) {
  const operationId = targetOf(call.apart.forwards, call.operationId, call.input)
  const kernel = yield* Kernel
  const operation = yield* Effect.option(kernel.operation(operationId))
  if (Option.isSome(operation) && operation.value.kind === 'query') return undefined
  if (call.threadId === undefined) return undefined
  const hold = yield* holdOf(call.threadId, call.threads)
  if (hold.state === 'free' || (hold.state === 'held' && (operationId === call.apart.sandboxed || operationId === call.apart.programs))) return undefined
  if (hold.state === 'held' && hold.why === 'plan' && call.threads.planning.includes(operationId)) return undefined

  return reasonOf({ hold, threadId: call.threadId, operationId })
})

/** What a wrapped CLI tells its agent about a refused call. No thread id: Codex trusts a hook by its text, once for all threads. */
const cliRefusal =
  'This thread only reads (its setting, or plan mode), so this call was not run. Answer with what you found, or say what you would change; only a person can let this thread write.'

const cliShellHint =
  'This thread only reads (its setting, or plan mode): commands run in a sandbox that refuses every write outside their temporary folder ($TMPDIR). Do not look for another way; say what you would change.'

export const OnlyReads = { key, planKey, holdOf, stateOf, refusal, planRefusal, cliRefusal, cliShellHint } as const
