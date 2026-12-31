import { contributeEach, type EachContribution, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { invoke, Kernel } from '@notrecode/kernel/kernel-service'
import { runsChildren } from '@notrecode/runs/contracts'
import { threadsGet } from '@notrecode/threads/contracts'
import { Effect, Option, Schema, Stream } from 'effect'
import type { MembersFailure, Right } from './contracts.ts'
import { type Decision, Policy, type Snapshot, type ThreadFacts } from './policy.ts'

interface Who {
  readonly snapshot: Snapshot
  readonly invocation: Invocation
}

/** What the members guards already know how to answer (`makeAccess`): this file decides nothing on its own. */
export interface ThreadChangesOptions {
  readonly current: Effect.Effect<Snapshot, MembersFailure>
  readonly exempt: (snapshot: Snapshot, invocation: Invocation) => boolean
  readonly administers: (who: Who) => boolean
  readonly actsForNobody: (invocation: Invocation) => Effect.Effect<boolean, never, Kernel>
  readonly decide: (
    options: Who & { readonly operation: string; readonly right: Right; readonly thread: ThreadFacts; readonly project: string | null },
  ) => Decision
  readonly factsOf: (thread: string) => Effect.Effect<ThreadFacts | undefined, MembersFailure, Kernel>
  readonly threadOfRun: (run: string) => Effect.Effect<string | null | undefined, MembersFailure, Kernel>
  readonly subjectOf: (invocation: Invocation) => string
  readonly asLookup: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
}

/** How far a change reaches: one thread, one run or trigger (its thread decides), or more than one thread. */
type Reach = { readonly thread: string } | { readonly run: string } | { readonly trigger: string } | 'beyond'

/** The settings that hold a thread's agent and its budgets, and the profile that may carry both. */
const ownedPlugins: ReadonlySet<string> = new Set(['agent-presets', 'budgets'])
const headOf = (key: string) => key.split('.')[0] ?? key
const isOwned = (key: string) => ownedPlugins.has(headOf(key)) || key === 'profile.default'

/**
 * Settings that hold for everyone and that an admin writes: how turns run and ask, who is who and who may do what
 * (members and what it needs), and the installation itself. The rest is not decided here.
 */
const turnPlugin = 'agent-loop'
const rightsPlugins: ReadonlySet<string> = new Set(['members', 'threads'])
const installationKeys: ReadonlySet<string> = new Set([
  'approvals',
  'participant',
  'profile',
  'sharing',
  'trust',
  'server',
  'secrets',
  'dataDir',
  'sqlite',
  'planCacheCapacity',
  'events',
  'storage',
  'plugins',
])
const isGuardedPlugin = (id: string) => ownedPlugins.has(id) || id === turnPlugin || rightsPlugins.has(id)
const isGuarded = (key: string) => isGuardedPlugin(headOf(key)) || installationKeys.has(headOf(key))

/** Keeps the fields a check does not read, so a filtered answer is the answer it was given. */
const rest = [Schema.Record(Schema.String, Schema.Unknown)] as const

const Anything = Schema.Unknown
const PresetTarget = Schema.Struct({ threadId: Schema.optionalKey(Schema.String) })
const BudgetTarget = Schema.Struct({ id: Schema.String, scope: Schema.String, subject: Schema.optionalKey(Schema.String) })
type BudgetTarget = typeof BudgetTarget.Type
const BudgetRow = Schema.StructWithRest(Schema.Struct({ budget: Schema.StructWithRest(BudgetTarget, rest) }), rest)
const BudgetNamed = Schema.Struct({ id: Schema.String, runId: Schema.optionalKey(Schema.String) })
const StatusTarget = Schema.Struct({ id: Schema.optionalKey(Schema.String) })
const StatusRow = Schema.StructWithRest(
  Schema.Struct({
    scope: Schema.String,
    metric: Schema.String,
    subject: Schema.NullOr(Schema.String),
    held: Schema.Array(Schema.StructWithRest(Schema.Struct({ runId: Schema.String }), rest)),
  }),
  rest,
)
type StatusRow = typeof StatusRow.Type
const BudgetAnswer = Schema.StructWithRest(Schema.Struct({ statuses: Schema.Array(StatusRow) }), rest)
const SettingWrite = Schema.Struct({ key: Schema.String, scope: Schema.optionalKey(Schema.String), thread: Schema.optionalKey(Schema.String) })
const HistoryRow = Schema.StructWithRest(
  Schema.Struct({
    id: Schema.String,
    key: Schema.String,
    scope: Schema.String,
    thread: Schema.optional(Schema.String),
    via: Schema.String,
    revertedBy: Schema.NullOr(Schema.String),
  }),
  rest,
)
const UndoTarget = Schema.Struct({ scope: Schema.optionalKey(Schema.String) })
const DocumentWrite = Schema.StructWithRest(
  Schema.Struct({
    apply: Schema.optionalKey(Schema.Boolean),
    dryRun: Schema.optionalKey(Schema.Boolean),
    scope: Schema.optionalKey(Schema.String),
    thread: Schema.optionalKey(Schema.String),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
)
const DocumentChanges = Schema.Struct({ changes: Schema.Array(Schema.Struct({ key: Schema.String, action: Schema.String })) })
const Refusal = Schema.Struct({ message: Schema.String, hint: Schema.String })
const Named = Schema.Struct({ id: Schema.String })
const PluginNamed = Schema.Struct({ id: Schema.optionalKey(Schema.String) })
const SubjectThread = Schema.Struct({ threadId: Schema.NullOr(Schema.String) })
const SettingRead = Schema.StructWithRest(
  Schema.Struct({
    key: Schema.optionalKey(Schema.String),
    keys: Schema.optionalKey(Schema.Array(Schema.String)),
    plugin: Schema.optionalKey(Schema.String),
    plugins: Schema.optionalKey(Schema.Array(Schema.String)),
    thread: Schema.optionalKey(Schema.String),
    threadId: Schema.optionalKey(Schema.String),
  }),
  rest,
)
const SettingChange = Schema.Struct({ key: Schema.String, scope: Schema.String })

const decodeBudgetRows = Schema.decodeUnknownEffect(Schema.Array(BudgetRow))
const decodeSubjectThread = Schema.decodeUnknownEffect(SubjectThread)
const decodeHistory = Schema.decodeUnknownEffect(Schema.Array(HistoryRow))
const decodeDocumentChanges = Schema.decodeUnknownEffect(DocumentChanges)
const decodeRefusal = Schema.decodeUnknownEffect(Refusal)
const decodeSettingRead = Schema.decodeUnknownOption(SettingRead)
const decodeSettingChange = Schema.decodeUnknownOption(SettingChange)

const reachOfBudget = ({ scope, subject }: BudgetTarget): Reach => {
  if (subject !== undefined && scope === 'thread') return { thread: subject }
  if (subject !== undefined && scope === 'run') return { run: subject }
  if (subject !== undefined && scope === 'trigger') return { trigger: subject }
  return 'beyond'
}
const reachOfSetting = (input: { readonly scope?: string | undefined; readonly thread?: string | undefined }): Reach =>
  input.thread !== undefined && (input.scope === undefined || input.scope === 'thread') ? { thread: input.thread } : 'beyond'

interface Needs {
  readonly operation: string
  readonly right: Right
}
const steering: Needs = { operation: 'agent.mode', right: 'steer' }
const approving: Needs = { operation: 'runs.approve', right: 'approve' }

const beyondThread = Verdict.deny('this holds beyond one thread, so only an owner or admin of the organization changes it')
const unknownThread = (thread: string) => Verdict.deny(`there is no thread ${thread} you may change; \`notre threads list\` shows the ones you read`)
const unknownBudget = (id: string) => Verdict.deny(`there is no budget ${id} you may read or change; \`notre budgets list\` shows the ones you see`)
const unread = Verdict.deny('what this call changes could not be read, so nothing was changed. Retry.')

/**
 * Changing a thread's agent, budget or any other setting of one thread is steering that thread: the right `agent.mode`
 * checks. What holds beyond one thread (the default agent, a saved agent, a budget of a project, of a person or of the
 * whole installation, and what decides who may do what) needs an admin. The same settings written through `config.*`,
 * a profile or a plugin's switch follow the same two rules, and what a caller cannot read answers like what does not
 * exist. Operations are selected by id: members depends on none of these plugins.
 */
export const makeThreadChanges = (options: ThreadChangesOptions): ReadonlyArray<EachContribution> => {
  const { administers, exempt, factsOf } = options

  const allows = (who: Who, thread: ThreadFacts, needs: Needs) => options.decide({ ...who, ...needs, thread, project: thread.project })
  const reads = (who: Who, thread: ThreadFacts) => allows(who, thread, { operation: threadsGet.id, right: 'read' }).allowed
  const steers = (who: Who, thread: ThreadFacts) => allows(who, thread, steering)

  /** Whether the caller may know what is set for a thread; an admin also knows it of a thread that is gone. */
  const knows = (who: Who, thread: string) =>
    Effect.map(factsOf(thread), facts => (facts === undefined ? administers(who) : reads(who, facts) || steers(who, facts).allowed))

  /** The thread whoever started a trigger or a run says it belongs to, also before it exists; `null` when nobody does. */
  const vouchedThread = (scope: 'run' | 'trigger', subject: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const { threadId } = yield* kernel.invokeEncoded('budgets.threadOf', { scope, subject }).pipe(options.asLookup, Effect.flatMap(decodeSubjectThread))

      return threadId
    })
  const threadOf = (reach: Exclude<Reach, 'beyond'>) => {
    if ('thread' in reach) return Effect.succeed(reach.thread)
    if ('trigger' in reach) return vouchedThread('trigger', reach.trigger)
    return Effect.flatMap(options.threadOfRun(reach.run), thread => (thread === undefined ? vouchedThread('run', reach.run) : Effect.succeed(thread)))
  }

  /** Whether the caller reads every thread a run and the runs it started belong to: a sum over them says no more than those. */
  const knowsRun = (who: Who, run: string) =>
    Effect.gen(function* () {
      const root = yield* options.threadOfRun(run)
      if (typeof root !== 'string') return false
      const children = yield* invoke(runsChildren, { runId: run }).pipe(options.asLookup)
      const threads = new Set([root, ...children.map(child => child.threadId)])

      return yield* Effect.forEach(threads, thread => (thread === null ? Effect.succeed(false) : knows(who, thread))).pipe(
        Effect.map(each => each.every(Boolean)),
      )
    }).pipe(Effect.orElseSucceed(() => false))

  const judge = (who: Who, reach: Reach, needs: Needs = steering) =>
    Effect.gen(function* () {
      if (administers(who)) return Verdict.allow
      if (reach === 'beyond') return beyondThread
      const hidden = 'thread' in reach ? unknownThread(reach.thread) : beyondThread
      const thread = yield* threadOf(reach)
      const facts = typeof thread === 'string' ? yield* factsOf(thread) : undefined
      if (facts === undefined) return hidden
      const decision = allows(who, facts, needs)

      if (decision.allowed) return Verdict.allow
      return reads(who, facts) ? Verdict.deny(decision.reason) : hidden
    })

  const worst = (who: Who, reaches: ReadonlyArray<Reach>) =>
    Effect.map(
      Effect.forEach(reaches, reach => judge(who, reach)),
      verdicts => verdicts.find(verdict => verdict._tag !== 'Allow') ?? Verdict.allow,
    )

  /**
   * Writing one setting. For one thread it is steering that thread, and letting its agent do more unasked is approving
   * there; a server job that acts for nobody sets up the threads it opens. Beyond one thread, `isGuarded` says what is an admin's.
   */
  const judgeSetting = (who: Who, key: string, reach: Reach) =>
    Effect.gen(function* () {
      if (reach === 'beyond') return isGuarded(key) ? yield* judge(who, reach) : Verdict.allow
      if (!isOwned(key) && (yield* options.actsForNobody(who.invocation))) return Verdict.allow

      return yield* judge(who, reach, headOf(key) === 'approvals' ? approving : steering)
    })

  /** One guard: whoever no check applies to passes, and a check that cannot be made refuses. */
  const guarded = <A>(id: string, input: Schema.Codec<A, unknown>, check: (call: A, who: Who) => Effect.Effect<Verdict, unknown, Kernel>): EachContribution => {
    const decode = Schema.decodeUnknownEffect(input)
    return contributeEach({
      select: operation => operation.id === id,
      build: () => ({
        phase: 'admit',
        name: `admit-reach-${id}`,
        guard: call =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const snapshot = yield* options.current
            if (exempt(snapshot, invocation)) return Verdict.allow

            return yield* check(yield* decode(call), { snapshot, invocation })
          }).pipe(Effect.catch(() => Effect.succeed(unread))),
      }),
    })
  }
  const beyond = (id: string) => guarded(id, Anything, (_input, who) => judge(who, 'beyond'))

  const budgetWithId = (id: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const rows = yield* kernel.invokeEncoded('budgets.list', {}).pipe(options.asLookup, Effect.flatMap(decodeBudgetRows))

      return rows.find(row => row.budget.id === id)?.budget
    })
  /** A budget that belongs to a thread or a run the caller cannot read is not theirs to know of. */
  const seesBudget = (who: Who, budget: BudgetTarget) => {
    const reach = reachOfBudget(budget)
    if (reach === 'beyond' || administers(who)) return Effect.succeed(true)
    if ('run' in reach) return knowsRun(who, reach.run)
    return Effect.flatMap(threadOf(reach), thread => (thread === null ? Effect.succeed(true) : knows(who, thread)))
  }

  const changesBudget = (named: typeof BudgetNamed.Type, who: Who) =>
    Effect.gen(function* () {
      const budget = yield* budgetWithId(named.id)
      // An admin's unknown id goes on to the operation, which says so itself.
      if (budget === undefined) return administers(who) ? Verdict.allow : unknownBudget(named.id)
      if (!(yield* seesBudget(who, budget))) return unknownBudget(named.id)

      return yield* worst(who, [reachOfBudget(budget), ...(named.runId === undefined ? [] : [{ run: named.runId }])])
    })

  const setsBudget = ({ budget }: typeof BudgetRow.Type, who: Who) =>
    Effect.gen(function* () {
      const asked = yield* judge(who, reachOfBudget(budget))
      if (asked._tag !== 'Allow') return asked
      const existing = yield* budgetWithId(budget.id)
      if (existing === undefined) return Verdict.allow
      if (!(yield* seesBudget(who, existing))) return Verdict.deny(`the budget id ${budget.id} cannot be used here; choose another one`)

      return yield* judge(who, reachOfBudget(existing))
    })

  const readsBudget = ({ id }: typeof StatusTarget.Type, who: Who) =>
    Effect.gen(function* () {
      if (id === undefined || administers(who)) return Verdict.allow
      const budget = yield* budgetWithId(id)

      return budget !== undefined && (yield* seesBudget(who, budget)) ? Verdict.allow : unknownBudget(id)
    })

  const history = (scope: string | undefined) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const query = { limit: 500, ...(scope === undefined ? {} : { scope }) }

      return yield* kernel.invokeEncoded('config.history', query).pipe(options.asLookup, Effect.flatMap(decodeHistory))
    })
  /** Putting a value back is writing it: the remembered change says where. */
  const putsBack = (who: Who, row: typeof HistoryRow.Type | undefined) => {
    if (row === undefined) return judge(who, 'beyond')
    return judgeSetting(who, row.key, reachOfSetting(row))
  }

  /** A whole document is judged by what its own preview says it changes. */
  const writesDocument = (operation: 'config.import' | 'config.write') =>
    guarded(operation, DocumentWrite, (write, who) =>
      Effect.gen(function* () {
        const imports = operation === 'config.import'
        if (administers(who) || (imports ? write.apply !== true : write.dryRun === true)) return Verdict.allow
        const { apply: _apply, ...document } = write
        const kernel = yield* Kernel
        const { changes } = yield* kernel
          .invokeEncoded(operation, imports ? document : { ...document, dryRun: true })
          .pipe(Effect.flatMap(decodeDocumentChanges))
        const written = changes.filter(change => change.action !== 'unchanged')
        const verdicts = yield* Effect.forEach(written, ({ key }) => judgeSetting(who, key, imports ? 'beyond' : reachOfSetting(write)))

        return verdicts.find(verdict => verdict._tag !== 'Allow') ?? Verdict.allow
      }).pipe(
        // The settings themselves refuse the document: their words say what to do about it.
        Effect.catchTag('OperationFailed', failed => Effect.map(decodeRefusal(failed.error), ({ message, hint }) => Verdict.deny(`${message}. ${hint}`))),
      ),
    )

  /** Filters an answer for whoever a check applies to; one that cannot be checked ends the call rather than leave whole. */
  const narrowed = <A>(id: string, output: Schema.Codec<A, unknown>, map: (answer: A, who: Who) => Effect.Effect<A, unknown, Kernel>): EachContribution => {
    const decode = Schema.decodeUnknownEffect(output)
    return contributeEach({
      select: operation => operation.id === id,
      build: () => ({
        phase: 'finalize',
        name: `filter-${id}`,
        band: 'policy',
        map: answer =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const who = { snapshot: yield* options.current, invocation }
            if (exempt(who.snapshot, invocation) || administers(who)) return answer

            return yield* map(yield* decode(answer), who)
          }).pipe(Effect.orDie),
      }),
    })
  }

  const isQuota = (metric: string) => metric === 'quotaPercent' || metric === 'quotaShare'
  /**
   * Whether the sum of a row covers only what the caller reads: a thread's, a run's, and the caller's own spend. A sum
   * over an installation, a project or an account also counts threads the caller may not know of.
   */
  const seesStatus = ({ scope, subject, metric }: StatusRow, who: Who) => {
    const me = options.subjectOf(who.invocation)
    if (subject === null || isQuota(metric)) return Effect.succeed(false)
    if (scope === 'thread') return knows(who, subject)
    if (scope === 'run') return knowsRun(who, subject)
    return Effect.succeed(scope === 'participant' && subject === me && !Policy.isGuest(me))
  }
  const ownStatuses = (rows: ReadonlyArray<StatusRow>, who: Who) =>
    Effect.filter(rows, row => seesStatus(row, who)).pipe(
      Effect.flatMap(
        Effect.forEach(row =>
          Effect.map(
            Effect.filter(row.held, ({ runId }) => knowsRun(who, runId)),
            held => ({ ...row, held }),
          ),
        ),
      ),
    )

  /** A read of these settings for a thread the caller cannot read answers as it does without the thread. */
  const readsSettings = (id: string): EachContribution =>
    contributeEach({
      select: operation => operation.id === id,
      build: () => ({
        phase: 'prepare',
        name: `narrow-${id}`,
        band: 'policy',
        map: input =>
          Effect.gen(function* () {
            const read = Option.getOrUndefined(decodeSettingRead(input))
            const thread = read?.thread ?? read?.threadId
            if (read === undefined || thread === undefined) return input
            const keys = [...(read.key === undefined ? [] : [read.key]), ...(read.keys ?? [])]
            const plugins = [...(read.plugin === undefined ? [] : [read.plugin]), ...(read.plugins ?? [])]
            const named = keys.length > 0 || plugins.length > 0
            if (named && !keys.some(isOwned) && !plugins.some(plugin => ownedPlugins.has(plugin))) return input
            const invocation = yield* CurrentInvocation
            const known = yield* Effect.gen(function* () {
              const who = { snapshot: yield* options.current, invocation }

              return exempt(who.snapshot, invocation) || (yield* knows(who, thread))
            }).pipe(Effect.orElseSucceed(() => false))
            if (known) return input

            const { thread: _thread, threadId: _threadId, ...withoutThread } = read
            return withoutThread
          }),
      }),
    })

  return [
    guarded('agentPresets.set', PresetTarget, ({ threadId }, who) => judge(who, threadId === undefined ? 'beyond' : { thread: threadId })),
    ...['agentPresets.create', 'agentPresets.update', 'agentPresets.remove', 'agentPresets.disable', 'agentPresets.enable'].map(beyond),
    ...['agents.save', 'agents.enable', 'agents.remove'].map(beyond),
    guarded('budgets.set', BudgetRow, setsBudget),
    ...['budgets.remove', 'budgets.override', 'budgets.resume'].map(id => guarded(id, BudgetNamed, changesBudget)),
    ...['config.set', 'config.unset'].map(id => guarded(id, SettingWrite, (write, who) => judgeSetting(who, write.key, reachOfSetting(write)))),
    guarded('config.revert', Named, ({ id }, who) =>
      Effect.flatMap(history(undefined), rows =>
        putsBack(
          who,
          rows.find(row => row.id === id),
        ),
      ),
    ),
    guarded('config.undo', UndoTarget, ({ scope }, who) =>
      Effect.flatMap(history(scope), rows =>
        putsBack(
          who,
          rows.find(row => (row.via === 'set' || row.via === 'unset') && row.revertedBy === null),
        ),
      ),
    ),
    writesDocument('config.import'),
    writesDocument('config.write'),
    ...['profiles.use', 'profiles.create', 'profiles.update', 'profiles.import', 'profiles.remove', 'installation.restore'].map(beyond),
    ...['plugins.enable', 'plugins.disable', 'plugins.configure', 'plugins.update', 'plugins.remove'].map(operation =>
      // One that names none is about every plugin.
      guarded(operation, PluginNamed, ({ id }, who) => (id === undefined || isGuardedPlugin(id) ? judge(who, 'beyond') : Effect.succeed(Verdict.allow))),
    ),
    // Going back to one person's installation unloads what decides who may do what.
    ...['sharing.start', 'sharing.stop'].map(beyond),
    // Refused rather than answered with the default: a turn that cannot read its thread's agent must not run as another.
    guarded('agentPresets.resolve', PresetTarget, ({ threadId }, who) =>
      threadId === undefined
        ? Effect.succeed(Verdict.allow)
        : Effect.map(knows(who, threadId), known =>
            known ? Verdict.allow : Verdict.deny(`there is no thread ${threadId} you may read; \`notre threads list\` shows the ones you do`),
          ),
    ),
    guarded('budgets.get', StatusTarget, readsBudget),
    guarded('budgets.status', StatusTarget, readsBudget),
    narrowed('budgets.status', Schema.Array(StatusRow), ownStatuses),
    narrowed('budgets.get', BudgetAnswer, (answer, who) => Effect.map(ownStatuses(answer.statuses, who), statuses => ({ ...answer, statuses }))),
    narrowed('budgets.list', Schema.Array(BudgetRow), (rows, who) => Effect.filter(rows, ({ budget }) => seesBudget(who, budget))),
    narrowed('config.history', Schema.Array(HistoryRow), (rows, who) =>
      Effect.filter(rows, row => {
        if (!isOwned(row.key) || row.scope !== 'thread') return Effect.succeed(true)
        // A document written to a thread is remembered without naming it.
        return row.thread === undefined ? Effect.succeed(false) : knows(who, row.thread)
      }),
    ),
    ...['config.get', 'config.values', 'config.search', 'config.diff', 'config.resolve'].map(readsSettings),
    // The feed says that a setting changed, so a page reads it again; a thread's value stays with who may read it there.
    contributeEach({
      select: operation => operation.id === 'config.changes',
      build: () => ({
        phase: 'around',
        name: 'narrow-config.changes',
        band: 'policy',
        wrap: next => input =>
          Stream.unwrap(
            Effect.gen(function* () {
              const opened = next(input)
              const changes = Stream.isStream(opened) ? opened : Stream.fromEffect(opened)
              const invocation = yield* CurrentInvocation

              return changes.pipe(
                Stream.mapEffect(change => {
                  const { key, scope } = Option.getOrElse(decodeSettingChange(change), () => ({ key: '', scope: 'thread' }))
                  if (scope !== 'thread' || !isOwned(key)) return Effect.succeed(change)
                  return options.current.pipe(
                    Effect.map(snapshot => exempt(snapshot, invocation) || administers({ snapshot, invocation })),
                    Effect.orElseSucceed(() => false),
                    Effect.map(whole => (whole ? change : { key, scope, value: null })),
                  )
                }),
              )
            }),
          ),
      }),
    }),
  ]
}
