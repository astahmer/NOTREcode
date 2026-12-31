import { type EachContribution, Verdict } from '@notrecode/kernel/contribution'
import { Effect, Option, Schema } from 'effect'
import { makeThreadFinders } from './thread-finders.ts'
import type { Right } from './contracts.ts'
import { beyondThread, hiddenThread, type Needs, type ThreadGuardsOptions } from './thread-guards.ts'

const Named = Schema.Struct({ thread: Schema.optionalKey(Schema.String) })
const Subscribed = Schema.Struct({ threadId: Schema.String, subscriberThreadId: Schema.optionalKey(Schema.String) })
const Child = Schema.Struct({ childThreadId: Schema.String })
const Routed = Schema.Struct({ target: Schema.Struct({ _tag: Schema.String, thread: Schema.optionalKey(Schema.String) }) })
const Moved = Schema.Struct({ project: Schema.String })
const Purged = Schema.Struct({ threads: Schema.Array(Schema.String), forks: Schema.optionalKey(Schema.Array(Schema.String)) })
const Pruned = Schema.Struct({ runIds: Schema.optionalKey(Schema.Array(Schema.String)) })
const Line = Schema.Struct({ queue: Schema.optionalKey(Schema.String), bookmark: Schema.String })
const Mirrors = Schema.Struct({ thread: Schema.optionalKey(Schema.String), channel: Schema.optionalKey(Schema.String) })

const Batch = Schema.Struct({ batch: Schema.String })
const OnBoard = Schema.Struct({ boardId: Schema.String })
const BoardPlace = Schema.Struct({ board: Schema.Struct({ thread: Schema.NullOr(Schema.String), project: Schema.NullOr(Schema.String) }) })
const StartedFrom = Schema.Struct({ threadId: Schema.String })
const OfThread = Schema.Struct({ threadId: Schema.NullOr(Schema.String) })
const StewardRow = Schema.Struct({ config: OfThread })
const Queued = Schema.Struct({ bookmark: Schema.String, by: Schema.NullOr(Schema.String) })
const Queue = Schema.Struct({
  entries: Schema.Array(Queued),
  open: Schema.Array(Schema.Struct({ ...Queued.fields, thread: Schema.NullOr(Schema.String) })),
})

const threadIdLength = 36

/**
 * Starting, stopping or moving work in a thread needs the right to do so there, also when the call leaves out its own
 * thread, or names a goal, a plan, a question, a landing or a folder instead. What acts in no thread is decided by the
 * role in its project, or is an admin's. Selected by id: members depends on none of these plugins.
 */
export const makeThreadWork = (options: ThreadGuardsOptions): ReadonlyArray<EachContribution> => {
  const { judge, worst, guarded, lookedUp, known, only, byRole, needsOf, own, found, goals, plans, inRepository } = makeThreadFinders(options)
  const questions = {
    row: 'questions.get',
    answer: OfThread,
    threadOf: ({ threadId }: typeof OfThread.Type) => threadId,
    noun: 'question',
    list: 'notre questions list',
    decides: true,
  }
  const stewards = {
    row: 'prSteward.status',
    answer: StewardRow,
    threadOf: ({ config }: typeof StewardRow.Type) => config.threadId,
    noun: 'pull request steward',
    list: 'notre prSteward list',
  }

  /** A line of the landing queue is its thread's; one a person queued, or that names no known thread, is an admin's. */
  const onLine = (operation: string) =>
    guarded(operation, Line, ({ queue, bookmark }, who) =>
      Effect.gen(function* () {
        const { entries, open } = yield* lookedUp('landing.queue', queue === undefined ? {} : { queue }, Queue)
        const calling = who.invocation.scope.thread
        const threadOf = ({ by, thread }: { readonly by: string | null; readonly thread?: string | null }) => {
          if (typeof thread === 'string') return thread
          const id = by?.startsWith('thread-') === true ? by.slice('thread-'.length) : ''
          if (id.length === threadIdLength) return id
          // A short name counts only for the thread that carries it: nobody else is looked for behind it.
          return id.length >= 8 && calling?.startsWith(id) === true ? calling : null
        }
        const threads = [...entries, ...open].filter(line => line.bookmark === bookmark).map(threadOf)
        const named = threads.flatMap(thread => (thread === null ? [] : [thread]))
        const all = named.length > 0 && named.length === threads.length

        return all
          ? yield* worst([...new Set(named)].map(thread => judge(who, thread, { operation, right: 'approve' }, beyondThread)))
          : only(who, beyondThread)
      }),
    )

  /** A whiteboard is its thread's; one of no thread follows the role in its project, as the list shows it. */
  const onBoard = (operation: string, right: Right) =>
    guarded(operation, OnBoard, ({ boardId }, who) =>
      Effect.gen(function* () {
        const row = Option.getOrUndefined(yield* known(lookedUp('whiteboard.read', { boardId }, BoardPlace)))
        if (row === undefined) return Verdict.allow
        const { thread, project } = row.board
        const hidden = Verdict.deny(
          `there is no whiteboard ${boardId} you may ${right === 'read' ? 'read' : 'change'}; \`notre whiteboard list\` shows the ones you read`,
        )
        if (thread !== null) return yield* judge(who, thread, needsOf(operation, right), hidden)
        const allows = (needs: Needs) => options.decide({ ...who, ...needs, thread: undefined, project })
        const decision = allows(needsOf(operation, right))
        if (decision.allowed) return Verdict.allow

        return allows(needsOf(operation, 'read')).allowed ? Verdict.deny(decision.reason) : hidden
      }),
    )

  const asSteerer: Needs = { operation: 'agent.steer', right: 'steer' }
  /** Who gets the notices: the calling thread, else the one the call names. */
  const subscribing = (operation: string) =>
    guarded(operation, Subscribed, ({ subscriberThreadId }, who) => {
      const subscriber = who.invocation.scope.thread ?? subscriberThreadId
      return subscriber === undefined ? Effect.succeed(Verdict.allow) : judge(who, subscriber, asSteerer)
    })

  return [
    ...['questions.ask', 'projectScripts.run', 'bestof.start', 'swarm.start', 'goals.create', 'plans.start', 'threads.mute'].map(id => own(id, 'steer')),
    ...['artifacts.deliver', 'whiteboard.create'].map(id => own(id, 'queue')),
    ...['whiteboard.read', 'whiteboard.export'].map(id => onBoard(id, 'read')),
    // Opening a board copies its drawing into the shared panel the first time: a write, so it needs the right to draw.
    ...['whiteboard.open', 'whiteboard.draw', 'whiteboard.restore', 'whiteboard.update'].map(id => onBoard(id, 'edit')),
    onBoard('whiteboard.remove', 'manage'),
    own('envelopes.create', 'approve'),
    // A file stored for no thread is nobody's but its reader's: a page, an upload before its message.
    guarded('artifacts.put', Named, ({ thread }, who) => {
      const named = thread ?? who.invocation.scope.thread
      return named === undefined ? Effect.succeed(Verdict.allow) : judge(who, named, { operation: 'artifacts.put', right: 'queue' })
    }),
    ...['block', 'complete', 'extend', 'pause', 'resume', 'update'].map(verb => found(`goals.${verb}`, 'steer', goals)),
    ...['cancel', 'extend', 'pause', 'resume'].map(verb => found(`plans.${verb}`, 'steer', plans)),
    ...['approve', 'reject'].map(verb => found(`plans.${verb}`, 'approve', plans)),
    ...['escalate', 'link', 'unlink'].map(verb => found(`questions.${verb}`, 'steer', questions)),
    ...['check', 'stop'].map(verb => found(`prSteward.${verb}`, 'steer', stewards)),
    found('prSteward.merge', 'approve', stewards),
    ...['threads.subscribe', 'threads.unsubscribe'].map(subscribing),
    guarded('agent.timeLimit', Child, ({ childThreadId }, who) => judge(who, childThreadId, { operation: 'agent.timeLimit', right: 'steer' })),
    guarded('delegation.resolve', Child, ({ childThreadId }, who) => judge(who, childThreadId, { operation: 'delegation.resolve', right: 'steer' })),
    guarded('models.route.set', Routed, ({ target }, who) =>
      target._tag === 'Thread' && target.thread !== undefined
        ? judge(who, target.thread, { operation: 'models.route.set', right: 'steer' })
        : Effect.succeed(only(who, beyondThread)),
    ),
    // The thread itself by `defaultOperationRights`; the project it goes to as a new thread there would be.
    guarded('threads.setProject', Moved, ({ project }, who) => Effect.succeed(byRole(who, { operation: 'threads.create', right: 'queue' }, project))),
    guarded('threads.delete', Purged, ({ threads, forks = [] }, who) =>
      worst([...threads, ...forks].map(thread => judge(who, thread, { operation: 'threads.delete', right: 'manage' }))),
    ),
    guarded('runs.prune', Pruned, ({ runIds = [] }, who) =>
      runIds.length === 0
        ? Effect.succeed(only(who, beyondThread))
        : worst(
            runIds.map(run =>
              Effect.flatMap(options.threadOfRun(run), thread => {
                if (thread === undefined) return Effect.succeed(Verdict.allow)
                return thread === null ? Effect.succeed(only(who, beyondThread)) : judge(who, thread, { operation: 'runs.prune', right: 'manage' })
              }),
            ),
          ),
    ),
    // A batch is cleared as its thread is managed; each attempt's workspace is decided again on its own thread.
    guarded('bestof.discard', Batch, ({ batch }, who) =>
      Effect.flatMap(known(lookedUp('bestof.get', { batch }, StartedFrom)), row => {
        const thread = Option.getOrUndefined(row)?.threadId
        const hidden = Verdict.deny(`there is no batch ${batch} you may change; \`notre bestof list\` shows the ones of a thread`)

        return thread === undefined ? Effect.succeed(Verdict.allow) : judge(who, thread, { operation: 'bestof.discard', right: 'manage' }, hidden)
      }),
    ),
    ...['landing.drop', 'landing.requeue'].map(onLine),
    ...['chatBridge.pause', 'chatBridge.resume'].map(operation =>
      guarded(operation, Mirrors, ({ thread, channel }, who) =>
        thread === undefined || channel !== undefined
          ? Effect.succeed(only(who, beyondThread))
          : judge(who, thread, { operation, right: 'manage' }, hiddenThread(thread)),
      ),
    ),
    ...['abandon', 'bookmark.set', 'describe', 'duplicate', 'edit', 'fetch', 'new', 'rebase', 'revert', 'tag.set', 'undo'].map(verb =>
      inRepository(`vcs.${verb}`, 'steer'),
    ),
    inRepository('vcs.push', 'approve'),
    ...['landing.closePullRequest', 'landing.reorder', 'leftovers.abandon', 'leftovers.land', 'leftovers.remove', 'leftovers.keepCopy'].map(operation =>
      guarded(operation, Schema.Unknown, (_input, who) => Effect.succeed(only(who, beyondThread))),
    ),
  ]
}
