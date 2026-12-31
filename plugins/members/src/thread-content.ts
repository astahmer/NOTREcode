import { contributeEach, type EachContribution, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Effect, Option, Schema, Stream } from 'effect'
import { makeThreadFinders } from './thread-finders.ts'
import type { ThreadGuardsOptions } from './thread-guards.ts'

const Located = Schema.Struct({ root: Schema.optionalKey(Schema.String), thread: Schema.optionalKey(Schema.String) })
const Holder = Schema.Struct({ thread: Schema.NullOr(Schema.String) })
const Sourced = Schema.Struct({ source: Located, owner: Schema.optionalKey(Holder) })
const Held = Schema.Struct({ owner: Holder })
const Receipt = Schema.Struct({ threadId: Schema.NullOr(Schema.String) })
const Checked = Schema.Struct({ runId: Schema.optionalKey(Schema.String), threadId: Schema.optionalKey(Schema.String) })
const Since = Schema.Struct({ turn: Schema.optionalKey(Schema.String) })
const Compared = Schema.Struct({
  checkpointId: Schema.optionalKey(Schema.String),
  threadId: Schema.optionalKey(Schema.String),
  since: Schema.optionalKey(Since),
})
const Taken = Schema.Struct({ checkpointId: Schema.String })
const Shown = Schema.Struct({ threadId: Schema.optionalKey(Schema.String) })
const InFolder = Schema.Struct({ thread: Schema.optionalKey(Schema.String) })
const Opened = Schema.Struct({ _tag: Schema.Literal('Open'), location: Schema.Struct({ source: Located }) })

const decodeOpened = Schema.decodeUnknownOption(Opened)

const ofTheMachine = Verdict.deny('this names every process of the machine, so only an owner or admin of the organization reads it')

/**
 * What a thread did, changed and holds is read by whoever reads the thread, also when the call leaves out its own thread,
 * or names a goal, a plan, a check, a checkpoint, a run or a folder instead. What belongs to no thread follows the role in
 * its project. Selected by id: members depends on none of these plugins.
 */
export const makeThreadContent = (options: ThreadGuardsOptions): ReadonlyArray<EachContribution> => {
  const { judge, worst, guarded, lookedUp, known, asReader, byRole, own, found, goals, plans, onRepository, inRepository } = makeThreadFinders(options)

  /** What a check or a turn belongs to: an id nobody knows is the operation's to answer. */
  const readIn = (who: Parameters<typeof judge>[0], thread: string | null | undefined, hidden: Verdict) => {
    if (thread === undefined) return Effect.succeed(Verdict.allow)
    return thread === null ? Effect.succeed(byRole(who, asReader, undefined)) : judge(who, thread, asReader, hidden)
  }
  const named = (who: Parameters<typeof judge>[0], thread: string | undefined) => (thread === undefined ? [] : [judge(who, thread, asReader)])
  const inCalling = (who: Parameters<typeof judge>[0]) => {
    const thread = who.invocation.scope.thread
    return thread === undefined ? Effect.succeed(byRole(who, asReader, undefined)) : judge(who, thread, asReader)
  }

  return [
    ...['checks.runs', 'plans.fromTodos', 'delegation.activity', 'delegation.unresolved', 'threads.subscriptions'].map(id => own(id, 'read')),
    found('goals.get', 'read', goals),
    found('plans.get', 'read', plans),
    // Without a thread it says what the installation shows on every page.
    guarded('ui.statusItems', Shown, ({ threadId }, who) => worst(named(who, threadId))),
    guarded('checks.get', Checked, ({ runId, threadId }, who) => {
      if (runId === undefined) return threadId === undefined ? inCalling(who) : judge(who, threadId, asReader)
      const hidden = Verdict.deny(`there is no check ${runId} you may read; \`notre checks runs\` shows the ones of a thread`)
      const receipt = Effect.flatMap(known(lookedUp('checks.get', { runId }, Receipt)), row => readIn(who, Option.getOrUndefined(row)?.threadId, hidden))

      return worst([...named(who, threadId), receipt])
    }),
    guarded('checkpoints.diff', Compared, ({ checkpointId, threadId, since }, who) => {
      const byCheckpoint = (id: string) =>
        Effect.flatMap(known(lookedUp('checkpoints.diff', { checkpointId: id }, Receipt)), row =>
          readIn(who, Option.getOrUndefined(row)?.threadId, Verdict.deny(`there is no checkpoint ${id} you may read`)),
        )
      const byTurn = (run: string) =>
        Effect.flatMap(options.threadOfRun(run), thread => readIn(who, thread, Verdict.deny(`there is no turn ${run} you may read`)))
      const each = [
        ...named(who, threadId),
        ...(checkpointId === undefined ? [] : [byCheckpoint(checkpointId)]),
        ...(since?.turn === undefined ? [] : [byTurn(since.turn)]),
      ]

      return each.length === 0 ? inCalling(who) : worst(each)
    }),
    // The checkpoint's thread decides: its files go back, or a copy of it is made.
    guarded('checkpoints.rewind', Taken, ({ checkpointId }, who) =>
      Effect.flatMap(known(lookedUp('checkpoints.diff', { checkpointId }, Receipt)), row => {
        const needs = { operation: 'checkpoints.rewind', right: 'steer' } as const
        const thread = Option.getOrUndefined(row)?.threadId
        if (thread === undefined) return Effect.succeed(Verdict.allow)
        return thread === null
          ? Effect.succeed(byRole(who, needs, undefined))
          : judge(who, thread, needs, Verdict.deny(`there is no checkpoint ${checkpointId} you may change`))
      }),
    ),

    ...['vcs.log', 'vcs.show', 'vcs.diff', 'vcs.file'].map(id => inRepository(id, 'read')),
    inRepository('vcs.pullRequest.refs', 'steer'),
    ...['vcs.resolveSource', 'vcs.snapshot', 'code.definition', 'code.hover', 'code.outline', 'code.references'].map(id =>
      guarded(id, Sourced, ({ source, owner }, who) => worst([onRepository(who, source, asReader), ...named(who, owner?.thread ?? undefined)])),
    ),
    guarded('vcs.snapshot.release', Held, ({ owner: { thread } }, who) => {
      const needs = { operation: 'vcs.snapshot.release', right: 'steer' } as const
      return thread === null ? Effect.succeed(byRole(who, needs, undefined)) : judge(who, thread, needs)
    }),
    // The calling thread wins over the one the call names, as in these operations.
    ...['checkImages', 'download', 'list', 'mentions', 'readImage', 'readText', 'watch'].map(verb =>
      guarded(`fs.${verb}`, InFolder, ({ thread }, who) => {
        const at = who.invocation.scope.thread ?? thread
        return at === undefined ? Effect.succeed(byRole(who, asReader, undefined)) : judge(who, at, asReader)
      }),
    ),

    ...['machine.processes', 'machine.watch'].map(id =>
      guarded(id, Schema.Unknown, (_input, who) => Effect.succeed(options.administers(who) ? Verdict.allow : ofTheMachine)),
    ),

    // A page hears of a source somebody opens only when it may read it; moving inside a panel names none.
    contributeEach({
      select: ({ id }) => id === 'viewer.watch',
      build: () => ({
        phase: 'around',
        name: 'filter-viewer.watch',
        band: 'policy',
        wrap: next => input =>
          Stream.unwrap(
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const opened = next(input)
              const inner = Stream.isStream(opened) ? opened : Stream.fromEffect(opened)
              const shows = (request: Option.Option<typeof Opened.Type>) =>
                Effect.gen(function* () {
                  const source = Option.getOrUndefined(request)?.location.source
                  if (source === undefined) return true
                  const snapshot = yield* options.current
                  if (options.exempt(snapshot, invocation) || (yield* options.actsForNobody(invocation))) return true
                  const verdict = yield* onRepository({ snapshot, invocation }, source, asReader)

                  return verdict._tag === 'Allow'
                }).pipe(
                  withInvocation(invocation),
                  Effect.orElseSucceed(() => false),
                )

              return Stream.filterEffect(inner, element => shows(decodeOpened(element)))
            }),
          ),
      }),
    }),
  ]
}
