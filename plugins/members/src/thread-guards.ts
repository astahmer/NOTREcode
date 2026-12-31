import { contributeEach, type EachContribution, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { threadsGet } from '@notrecode/threads/contracts'
import { Effect, Option, Schema } from 'effect'
import type { MembersFailure, Right } from './contracts.ts'
import type { Decision, Snapshot, ThreadFacts } from './policy.ts'

export interface Who {
  readonly snapshot: Snapshot
  readonly invocation: Invocation
}

/** What the members guards already know how to answer (`makeAccess`): the guards built on it decide nothing on their own. */
export interface ThreadGuardsOptions {
  readonly current: Effect.Effect<Snapshot, MembersFailure>
  readonly exempt: (snapshot: Snapshot, invocation: Invocation) => boolean
  readonly administers: (who: Who) => boolean
  /** Whether a server job acts for nobody: no person's rights apply to it. */
  readonly actsForNobody: (invocation: Invocation) => Effect.Effect<boolean>
  readonly decide: (
    options: Who & { readonly operation: string; readonly right: Right; readonly thread: ThreadFacts | undefined; readonly project: string | null },
  ) => Decision
  readonly factsOf: (thread: string) => Effect.Effect<ThreadFacts | undefined, MembersFailure, Kernel>
  readonly threadOfRun: (run: string) => Effect.Effect<string | null | undefined, MembersFailure, Kernel>
  readonly asLookup: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
}

type Check<A> = (call: A, who: Who) => Effect.Effect<Verdict, unknown, Kernel>

export interface Needs {
  readonly operation: string
  readonly right: Right
}

/** The error an operation declares for an id nobody knows (`TriggerNotFound`, `ReviewNotFound`). */
const NotFound = Schema.Struct({ _tag: Schema.Literal('OperationFailed'), error: Schema.Struct({ _tag: Schema.String.check(Schema.isPattern(/NotFound$/u)) }) })
const isNotFound = Schema.is(NotFound)
/** The work files were read and hold no such ask; a read that failed says nothing of the kind. */
export const isNoAsk = Schema.is(Schema.Struct({ _tag: Schema.Literal('OperationFailed'), error: Schema.Struct({ reason: Schema.Literal('no-ask') }) }))

export const beyondThread = Verdict.deny('this holds beyond one thread, so only an owner or admin of the organization changes it')
export const namesNone = Verdict.deny(
  'this names no thread it acts in, so only an owner or admin of the organization may do it. Name a thread you may steer, then retry.',
)
export const unread = Verdict.deny('what this call is about could not be read, so nothing was done. Retry.')
/** What the caller may not know of is answered as what does not exist, in the words of what was asked. */
export const hiddenThread = (thread: string, right?: Right) =>
  Verdict.deny(`there is no thread ${thread} you may ${right === 'read' ? 'read' : 'change'}; \`notre threads list\` shows the ones you read`)

/** What every guard that has to find its thread first is made of: one way to judge a thread, one way to look something up. */
export const makeThreadGuards = (options: ThreadGuardsOptions) => {
  const { administers, factsOf } = options
  const allows = (who: Who, thread: ThreadFacts, needs: Needs) => options.decide({ ...who, ...needs, thread, project: thread.project })
  const asReader: Needs = { operation: threadsGet.id, right: 'read' }

  const judge = (who: Who, thread: string, needs: Needs, hidden: Verdict = hiddenThread(thread, needs.right)) =>
    Effect.gen(function* () {
      const facts = yield* factsOf(thread)
      // Nobody can say any more who may change a thread that is gone; only an owner, who never gets here, still does.
      if (facts === undefined) return hidden
      const decision = allows(who, facts, needs)

      if (decision.allowed) return Verdict.allow
      return allows(who, facts, asReader).allowed ? Verdict.deny(decision.reason) : hidden
    })
  const worst = <R>(verdicts: ReadonlyArray<Effect.Effect<Verdict, unknown, R>>) =>
    Effect.map(Effect.all(verdicts, { concurrency: 4 }), each => each.find(verdict => verdict._tag !== 'Allow') ?? Verdict.allow)

  /** Whoever no check applies to passes, and a check that cannot be made refuses. */
  const checked = <A>(input: Schema.Codec<A, unknown>, check: Check<A>) => {
    const decode = Schema.decodeUnknownEffect(input)

    return (call: Parameters<typeof decode>[0]) =>
      Effect.gen(function* () {
        const invocation = yield* CurrentInvocation
        const snapshot = yield* options.current
        if (options.exempt(snapshot, invocation) || (yield* options.actsForNobody(invocation))) return Verdict.allow

        return yield* check(yield* decode(call), { snapshot, invocation })
      }).pipe(Effect.catch(() => Effect.succeed(unread)))
  }
  /** One guard on the call of one operation. */
  const guarded = <A>(id: string, input: Schema.Codec<A, unknown>, check: Check<A>): EachContribution =>
    contributeEach({
      select: operation => operation.id === id,
      build: () => ({ phase: 'admit', name: `admit-thread-of-${id}`, guard: checked(input, check) }),
    })
  /** As the caller, for a read that decides itself who may have the answer. */
  const asked = <A>(operation: string, input: Schema.Json, answer: Schema.Codec<A, unknown>) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel

      return yield* kernel.invokeEncoded(operation, input).pipe(Effect.flatMap(Schema.decodeUnknownEffect(answer)))
    })
  const lookedUp = <A>(operation: string, input: Schema.Json, answer: Schema.Codec<A, unknown>) => options.asLookup(asked(operation, input, answer))
  /** None for an id nobody knows: the operation says so itself. Any other failure refuses the call. */
  const known = <A>(found: Effect.Effect<A, unknown, Kernel>) =>
    found.pipe(
      Effect.asSome,
      Effect.catch(error => (isNotFound(error) || isNoAsk(error) ? Effect.succeed(Option.none<A>()) : Effect.fail(error))),
    )

  /** The calling thread when the call names none, as the operation itself takes it; nothing to decide without one. */
  const calling = (operation: string, named: string | undefined, who: Who, without: Verdict = Verdict.allow) => {
    const thread = named ?? who.invocation.scope.thread
    return thread === undefined ? Effect.succeed(administers(who) ? Verdict.allow : without) : judge(who, thread, { operation, right: 'steer' })
  }

  /** By the role in the project, as a new thread there is. */
  const byRole = (who: Who, needs: Needs, project: string | undefined) => {
    const decision = options.decide({ ...who, ...needs, thread: undefined, project: project ?? who.invocation.scope.project ?? null })
    return decision.allowed ? Verdict.allow : Verdict.deny(decision.reason)
  }

  return { judge, worst, checked, guarded, asked, lookedUp, known, calling, asReader, byRole }
}
