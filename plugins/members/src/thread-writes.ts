import { type EachContribution, Verdict } from '@notrecode/kernel/contribution'
import { Effect, Option, Schema } from 'effect'
import type { Right } from './contracts.ts'
import { beyondThread, makeThreadGuards, namesNone, type Needs, type ThreadGuardsOptions, type Who } from './thread-guards.ts'
import { type Name, TriggerNames, TriggerRow } from './trigger-reads.ts'
import { WatchedCommands } from './watched-commands.ts'

/** What a trigger does: the threads and runs its action names, and the ones its source watches. */
interface Armed {
  readonly acts: ReadonlyArray<Name>
  readonly watches: ReadonlyArray<Name>
}

const Named = Schema.Struct({ id: Schema.String })
const TriggerChange = Schema.Struct({
  id: Schema.String,
  source: Schema.optionalKey(Schema.Json),
  action: Schema.optionalKey(Schema.Json),
  where: Schema.optionalKey(Schema.Json),
  dedupKey: Schema.optionalKey(Schema.Json),
})
const Answers = Schema.Struct({ decisions: Schema.Array(Schema.Struct({ runId: Schema.String })) })
const Answer = Schema.Struct({ runId: Schema.optionalKey(Schema.String) })
const Fired = Schema.Struct({ id: Schema.String, dryRun: Schema.optionalKey(Schema.Boolean) })
const NewTrigger = Schema.Struct({ id: Schema.optionalKey(Schema.String), source: Schema.Json, action: Schema.Json })
const Wake = Schema.Struct({ threadId: Schema.optionalKey(Schema.String), on: Schema.String, target: Schema.optionalKey(Schema.String) })
const FileWrite = Schema.Struct({ thread: Schema.optionalKey(Schema.String) })
const MaybeThread = Schema.Struct({ threadId: Schema.optionalKey(Schema.String) })
const Links = Schema.Struct({ threadId: Schema.optionalKey(Schema.String), nodes: Schema.Array(Schema.String), root: Schema.optionalKey(Schema.String) })
const Capture = Schema.Struct({ thread: Schema.optionalKey(Schema.String) })
const AskNamed = Schema.Struct({ id: Schema.String, into: Schema.optionalKey(Schema.String), root: Schema.optionalKey(Schema.String) })
const AsksNamed = Schema.Struct({ ids: Schema.optionalKey(Schema.Array(Schema.String)), root: Schema.optionalKey(Schema.String) })
const InProject = Schema.Struct({ root: Schema.optionalKey(Schema.String) })
const Synced = Schema.Struct({ ...InProject.fields, dryRun: Schema.optionalKey(Schema.Boolean) })
const Stack = Schema.Struct({ units: Schema.Array(Schema.Struct({ thread: Schema.String })) })
const ReviewNamed = Schema.Struct({ reviewId: Schema.optionalKey(Schema.String), reviewIds: Schema.optionalKey(Schema.Array(Schema.String)) })

const Delegated = Schema.Struct({ children: Schema.Array(Schema.Struct({ runId: Schema.String, threadId: Schema.String })) })
const AskRow = Schema.Struct({ path: Schema.String, threads: Schema.Array(Schema.String) })
const Entries = Schema.Array(Schema.Struct({ thread: Schema.String }))
const ReviewRow = Schema.Struct({ threadId: Schema.String })
/** One answer for a run nobody knows and for one the caller may not see, so the answer tells nobody which runs exist. */
export const hiddenRun = (run: string) => Verdict.deny(`there is no run ${run} you may name here; \`notre runs list\` shows the ones you read`)

const namesNoRun = Verdict.deny('name the run you answer; `notre runs list` shows the ones you read')

const approversCommand = Verdict.deny(
  'this trigger runs a command, so only somebody who may approve in every thread it names changes what it watches or does. Ask one of them; you can still rename it or turn it off.',
)
const adminsCommand = Verdict.deny(
  'this trigger runs a command and names no thread, so only an owner or admin of the organization changes what it watches or does. Ask one of them.',
)

const approversSetUp = Verdict.deny(
  'this trigger would run a command, so only somebody who may approve in every thread it names sets it up. Ask one of them, or wake the thread on a timer or a message, which runs none.',
)
const adminsSetUp = Verdict.deny(
  'this trigger would run a command and names no thread, so only an owner or admin of the organization sets it up. Ask one of them, or name a thread you may approve in.',
)

const approversRun = Verdict.deny(
  'this trigger runs a command, so only somebody who may approve in every thread it names fires it or turns it on. Ask one of them; you can still turn it off.',
)
const adminsRun = Verdict.deny(
  'this trigger runs a command and names no thread, so only an owner or admin of the organization fires it or turns it on. Ask one of them.',
)

/** What an action names stands where it acts; one that acts in what its source saw acts in every thread the source watches. */
const armedBy = ({ source, action }: Pick<TriggerRow, 'source' | 'action'>): Armed => {
  const named = TriggerNames.namedIn(action)
  const watched = TriggerNames.namedIn(source).filter(name => !TriggerNames.isTemplate(name))
  const acts = named.filter(name => !TriggerNames.isTemplate(name))

  return acts.length < named.length ? { acts: [...acts, ...watched], watches: [] } : { acts, watches: watched }
}

/**
 * Changing what a thread plans, when it wakes, its workspace, its asks or its reviews needs the right to do so in that
 * thread. The operations here name a trigger, an ask, a review or a queued landing, or take the calling thread when they
 * name none, so the thread is looked up; the ones that always name it are guarded by `defaultOperationRights` alone.
 * Whoever may not read the thread gets the answer of an id that does not exist. Selected by id: members depends on none
 * of these plugins.
 */
export const makeThreadWrites = (options: ThreadGuardsOptions): ReadonlyArray<EachContribution> => {
  const { administers } = options
  const { judge, worst, guarded, lookedUp, known, calling, asReader, byRole } = makeThreadGuards(options)

  /**
   * The thread of a run: its own, or the one a subagent was given that has not started yet, whose report is armed before
   * it runs. `null` when it has none, `undefined` when nobody knows the run.
   */
  const threadOf = ({ kind, id }: Name) =>
    Effect.gen(function* () {
      if (kind === 'thread') return id
      const thread = yield* options.threadOfRun(id)
      if (thread !== undefined) return thread
      const { children } = yield* lookedUp('delegation.lineage', { runIds: [id] }, Delegated).pipe(Effect.orElseSucceed(() => ({ children: [] })))

      return children.find(child => child.runId === id)?.threadId
    })

  /** `steer` in every thread it acts in, `read` in every other thread it names; one that acts in none is the organization's. */
  const arms = (who: Who, operation: string, { acts, watches }: Armed, hidden?: Verdict) =>
    Effect.gen(function* () {
      const steers: Needs = { operation, right: 'steer' }
      const judged = (names: ReadonlyArray<Name>, needs: Needs) =>
        Effect.forEach(names, name =>
          Effect.map(threadOf(name), thread => {
            if (thread === undefined) return Effect.succeed(hidden ?? hiddenRun(name.id))
            return thread === null ? undefined : judge(who, thread, needs, hidden ?? (name.kind === 'run' ? hiddenRun(name.id) : undefined))
          }),
        ).pipe(Effect.map(each => each.flatMap(verdict => (verdict === undefined ? [] : [verdict]))))
      const acting = yield* judged(acts, steers)
      const watching = yield* judged(watches, asReader)
      const own = acting.length > 0 || administers(who) ? Verdict.allow : namesNone

      return yield* worst([...acting, ...watching, Effect.succeed(own)])
    })
  const hiddenTrigger = (id: string) => Verdict.deny(`there is no trigger ${id} you may change; \`notre triggers list\` shows the ones you read`)
  const storedTrigger = (id: string) => known(lookedUp('triggers.get', { id }, TriggerRow))
  /**
   * What a command prints goes where the trigger's action sends it, and its filter and its deduplication key read it,
   * while the row says nothing of the command to who may not approve. So whoever changes one of them approves in every
   * thread the trigger names, or is an admin when it names none.
   */
  const approves = (
    who: Who,
    operation: string,
    { source, action }: Pick<TriggerRow, 'source' | 'action'>,
    refused: { readonly approvers: Verdict; readonly admins: Verdict },
  ) =>
    Effect.gen(function* () {
      const names = [...TriggerNames.namedIn(source), ...TriggerNames.namedIn(action)]
      if (names.length === 0) return administers(who) ? Verdict.allow : refused.admins
      const fixed = names.filter(name => name.kind === 'thread' || !TriggerNames.isTemplate(name))
      if (fixed.length === 0) return refused.approvers
      const verdicts = yield* Effect.forEach(fixed, name =>
        Effect.map(threadOf(name), thread => {
          if (thread === null) return Effect.succeed(Verdict.allow)
          return thread === undefined ? Effect.succeed(refused.approvers) : judge(who, thread, { operation, right: 'approve' })
        }),
      )
      const verdict = yield* worst(verdicts)

      return verdict._tag === 'Allow' ? verdict : refused.approvers
    })
  /** Who sets a trigger up runs the command it holds, so that asks for more than waking the thread does. */
  const setsUp = (who: Who, operation: string, trigger: Pick<TriggerRow, 'source' | 'action'>) =>
    Effect.gen(function* () {
      const steered = yield* arms(who, operation, armedBy(trigger))
      if (steered._tag !== 'Allow' || !WatchedCommands.runsIn(trigger)) return steered

      return yield* approves(who, operation, trigger, { approvers: approversSetUp, admins: adminsSetUp })
    })
  const changesStored = (operation: string, { id, source, action, where, dedupKey }: typeof TriggerChange.Type, who: Who) =>
    Effect.gen(function* () {
      const found = yield* storedTrigger(id)
      if (Option.isNone(found)) return Verdict.allow
      const stored = yield* arms(who, operation, armedBy(found.value), hiddenTrigger(id))
      if (stored._tag !== 'Allow' || [source, action, where, dedupKey].every(part => part === undefined)) return stored
      const moved = WatchedCommands.inTrigger(found.value)
        ? yield* approves(who, operation, found.value, { approvers: approversCommand, admins: adminsCommand })
        : Verdict.allow
      if (moved._tag !== 'Allow') return moved

      const changed = { source: source ?? found.value.source, action: action ?? found.value.action }
      return yield* source === undefined && action === undefined ? arms(who, operation, armedBy(changed)) : setsUp(who, operation, changed)
    })
  /** Whoever has a stored trigger run its command takes the right setting it up takes; `runs` says whether this call does. */
  const runsStored = (operation: string, id: string, who: Who, runs: (trigger: TriggerRow) => boolean) =>
    Effect.gen(function* () {
      const found = yield* storedTrigger(id)
      if (Option.isNone(found)) return Verdict.allow
      const steered = yield* arms(who, operation, armedBy(found.value), hiddenTrigger(id))
      if (steered._tag !== 'Allow' || !runs(found.value)) return steered

      return yield* approves(who, operation, found.value, { approvers: approversRun, admins: adminsRun })
    })
  /** Answering what a run waits for: `approve` in its thread, and by the role when it belongs to none. */
  const answersRun = (who: Who, run: string) =>
    Effect.gen(function* () {
      const answering: Needs = { operation: 'runs.approve', right: 'approve' }
      const thread = yield* options.threadOfRun(run)
      if (thread === undefined) return hiddenRun(run)

      return yield* thread === null ? Effect.succeed(byRole(who, answering, undefined)) : judge(who, thread, answering, hiddenRun(run))
    })
  const changesTrigger = (operation: string) => guarded(operation, TriggerChange, (change, who) => changesStored(operation, change, who))

  /**
   * An ask captured from a thread holds a person's message, so changing it needs the right in every thread it is linked
   * to; one linked to none is its owner's. An ask written in a plan is a line of the project's files, open to who edits them.
   */
  const onAsk = (who: Who, ask: { readonly id: string; readonly root: string | undefined }, needs: Needs) =>
    Effect.gen(function* () {
      const found = yield* known(lookedUp('workstream.asks.get', { id: ask.id, ...(ask.root === undefined ? {} : { root: ask.root }) }, AskRow))
      if (Option.isNone(found) || !found.value.path.startsWith('/')) return Verdict.allow
      const hidden = Verdict.deny(`there is no ask ^${ask.id} you may change; \`notre workstream asks list\` shows the ones you read`)
      if (found.value.threads.length === 0) return hidden

      return yield* worst(found.value.threads.map(thread => judge(who, thread, needs, hidden)))
    })

  const changesLinks = (operation: string) =>
    guarded(operation, Links, ({ threadId, nodes, root }, who) =>
      worst([calling(operation, threadId, who), ...(operation === 'workstream.link' ? nodes.map(id => onAsk(who, { id, root }, asReader)) : [])]),
    )

  const onReview = (operation: string, right: Right) =>
    guarded(operation, ReviewNamed, ({ reviewId, reviewIds }, who) =>
      worst(
        (reviewIds ?? (reviewId === undefined ? [] : [reviewId])).map(id =>
          Effect.gen(function* () {
            const found = yield* known(lookedUp('reviews.get', { reviewId: id }, ReviewRow))
            if (Option.isNone(found)) return Verdict.allow
            const hidden = Verdict.deny(`there is no review ${id} you may change; \`notre review list\` shows the ones you read`)

            return yield* judge(who, found.value.threadId, { operation, right }, hidden)
          }),
        ),
      ),
    )

  return [
    // Made under the id of one that exists, it takes that one's place.
    guarded('triggers.create', NewTrigger, ({ id, source, action }, who) =>
      worst([...(id === undefined ? [] : [changesStored('triggers.create', { id, source, action }, who)]), setsUp(who, 'triggers.create', { source, action })]),
    ),
    ...['triggers.update', 'triggers.disable', 'triggers.remove'].map(changesTrigger),
    guarded('triggers.enable', Named, ({ id }, who) => runsStored('triggers.enable', id, who, WatchedCommands.runsIn)),
    // A fire fills the action in with what the caller gives it; a dry run fills nothing in.
    guarded('triggers.fire', Fired, ({ id, dryRun }, who) =>
      runsStored('triggers.fire', id, who, trigger => dryRun !== true && WatchedCommands.runsInAction(trigger)),
    ),
    guarded('wake.me', Wake, ({ threadId, on, target }, who) => {
      const woken = threadId ?? who.invocation.scope.thread
      if (woken === undefined) return Effect.succeed(Verdict.allow)
      const targets = target === undefined ? [] : target.split(',').flatMap(id => (id.trim() === '' ? [] : [id.trim()]))
      const watches = on === 'thread' || on === 'run' ? targets.map((id): Name => ({ kind: on, id })) : []

      const steered = arms(who, 'wake.me', { acts: [{ kind: 'thread', id: woken }], watches })
      if (on !== 'poll' && on !== 'script') return steered

      return Effect.flatMap(steered, verdict =>
        verdict._tag === 'Allow'
          ? approves(who, 'wake.me', { source: {}, action: { threadId: woken } }, { approvers: approversSetUp, admins: adminsSetUp })
          : Effect.succeed(verdict),
      )
    }),
    // A turn writes in its own thread, where the approval rules decide. Any other call names the thread whose files it writes.
    guarded('fs.write', FileWrite, ({ thread }, who) => {
      if (who.invocation.scope.thread !== undefined) return Effect.succeed(Verdict.allow)
      if (thread === undefined) return Effect.succeed(administers(who) ? Verdict.allow : namesNone)

      return judge(who, thread, { operation: 'fs.write', right: 'steer' })
    }),
    // Without a name it answers the only run that waits, whoever's thread that is in.
    guarded('runs.approve', Answer, ({ runId }, who) => Effect.succeed(runId !== undefined || administers(who) ? Verdict.allow : namesNoRun)),
    // Each is looked at first: one the caller may not answer, and none is.
    guarded('runs.decideMany', Answers, ({ decisions }, who) => worst(decisions.map(({ runId }) => answersRun(who, runId)))),
    guarded('todos.write', MaybeThread, ({ threadId }, who) => calling('todos.write', threadId, who)),
    ...['workstream.link', 'workstream.unlink'].map(changesLinks),
    // What a new thread in the project needs, and to read each ask it starts on; the thread it makes is the caller's own.
    guarded('workstream.start', Links, ({ nodes, root }, who) =>
      worst([Effect.succeed(byRole(who, { operation: 'threads.create', right: 'queue' }, root)), ...nodes.map(id => onAsk(who, { id, root }, asReader))]),
    ),
    guarded('workstream.asks.capture', Capture, ({ thread }, who) => calling('workstream.asks.capture', thread, who, namesNone)),
    ...['merge', 'close', 'built', 'subject'].map(verb => {
      const operation = `workstream.asks.${verb}`
      return guarded(operation, AskNamed, ({ id, into, root }, who) =>
        worst([id, ...(into === undefined ? [] : [into])].map(ask => onAsk(who, { id: ask, root }, { operation, right: 'steer' }))),
      )
    }),
    guarded('workstream.asks.export', AsksNamed, ({ ids, root }, who) =>
      ids === undefined
        ? Effect.succeed(administers(who) ? Verdict.allow : beyondThread)
        : worst(ids.map(id => onAsk(who, { id, root }, { operation: 'workstream.asks.export', right: 'steer' }))),
    ),
    guarded('workstream.items.move', InProject, ({ root }, who) => Effect.succeed(byRole(who, { operation: 'workstream.items.move', right: 'steer' }, root))),
    // Without `dryRun: false` it writes nothing and shows what it would do.
    guarded('workstream.sync', Synced, ({ root, dryRun }, who) =>
      Effect.succeed(byRole(who, dryRun === false ? { operation: 'workstream.sync', right: 'approve' } : asReader, root)),
    ),
    guarded('workspaces.stack', Stack, ({ units }, who) =>
      worst(units.map(({ thread }) => judge(who, thread, { operation: 'workspaces.stack', right: 'steer' }))),
    ),
    ...['integrations.cancel', 'integrations.retry'].map(operation =>
      guarded(operation, Named, ({ id }, who) =>
        Effect.gen(function* () {
          const entries = yield* lookedUp('integrations.list', { id, limit: 500 }, Entries)
          const hidden = Verdict.deny(`there is no integration ${id} you may change; name its thread’s, as \`notre integrations list\` prints it`)

          return yield* worst(entries.map(({ thread }) => judge(who, thread, { operation, right: 'approve' }, hidden)))
        }),
      ),
    ),
    ...['workspaces.autoLand', 'integrations.move'].map(operation =>
      guarded(operation, Schema.Unknown, (_input, who) => Effect.succeed(administers(who) ? Verdict.allow : beyondThread)),
    ),
    ...['reviews.accept', 'reviews.reject', 'reviews.requestChanges'].map(operation => onReview(operation, 'approve')),
    onReview('reviews.comment', 'comment'),
  ]
}
