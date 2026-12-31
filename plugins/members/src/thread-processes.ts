import { contributeEach, type EachContribution, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import type { OperationDenied } from '@notrecode/kernel/errors'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { redactedArguments } from '@notrecode/threads/contracts'
import { Effect, Schema, type Scope, Stream } from 'effect'
import type { Right } from './contracts.ts'
import { Folders, threadOfFolder } from './thread-finders.ts'
import { makeThreadGuards, namesNone, type ThreadGuardsOptions, type Who } from './thread-guards.ts'
import { narrowed, rest, type ThreadReadsOptions } from './thread-rows.ts'

const OfThread = Schema.NullOr(Schema.String)
const Named = Schema.Struct({ name: Schema.String })
const Started = Schema.Struct({ name: Schema.String, thread: Schema.optionalKey(Schema.String) })
const Holders = Schema.Array(Schema.Struct({ name: Schema.String, thread: OfThread }))
const Process = Schema.StructWithRest(
  Schema.Struct({
    thread: OfThread,
    command: Schema.String,
    cwd: Schema.String,
    env: Schema.Record(Schema.String, Schema.String),
    log: Schema.String,
  }),
  rest,
)
type Process = typeof Process.Type
const HostRow = Schema.StructWithRest(
  Schema.Struct({ command: Schema.String, owner: Schema.NullOr(Schema.StructWithRest(Schema.Struct({ thread: OfThread }), rest)) }),
  rest,
)
type HostRow = typeof HostRow.Type
const Limits = Schema.Struct({
  limits: Schema.Array(Schema.StructWithRest(Schema.Struct({ surplus: Schema.Array(HostRow), leftAlone: Schema.Array(HostRow) }), rest)),
})
const HeavyRun = Schema.StructWithRest(Schema.Struct({ workspace: Schema.String, command: Schema.String }), rest)
type HeavyRun = typeof HeavyRun.Type
const Queue = Schema.StructWithRest(Schema.Struct({ directory: Schema.String, slots: Schema.Array(HeavyRun), waiting: Schema.Array(HeavyRun) }), rest)
const Disk = Schema.NullOr(Schema.StructWithRest(Schema.Struct({ path: Schema.String }), rest))
const Status = Schema.StructWithRest(Schema.Struct({ disk: Disk }), rest)
const Metrics = Schema.StructWithRest(
  Schema.Struct({
    disk: Disk,
    notrecode: Schema.Array(
      Schema.StructWithRest(
        Schema.Struct({ owner: Schema.StructWithRest(Schema.Struct({ kind: Schema.String, label: Schema.String, thread: OfThread }), rest) }),
        rest,
      ),
    ),
    threads: Schema.Array(Schema.StructWithRest(Schema.Struct({ thread: Schema.String }), rest)),
  }),
  rest,
)

const onlyAdmins = Verdict.deny('this ends every process of the machine, so only an owner or admin of the organization does it')
const veiled = (row: Process) => ({ ...row, command: redactedArguments, cwd: '', env: {}, log: '' })
const atHome = (disk: typeof Disk.Type) => (disk === null ? null : { ...disk, path: '~' })

export interface ProcessGuardsOptions extends ThreadGuardsOptions {
  /** Subscribed once it is run: one element each time a right is given or taken, decided on fresh state from then on. */
  readonly rightsChanges: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>
  readonly denied: (operation: string, reason: string) => OperationDenied
}

/**
 * A process belongs to the thread that started it: what it prints and what is typed into it needs `approve` there, as the
 * thread's tool calls do, and its run needs `steer`. One of no thread is the machine's. A name nobody uses and one the
 * caller may not know of get one answer. Selected by id: members depends on neither plugin.
 */
export const makeProcessGuards = (options: ProcessGuardsOptions): ReadonlyArray<EachContribution> => {
  const { judge, worst, checked, guarded, lookedUp, calling, asReader } = makeThreadGuards(options)
  const reaches =
    (operation: string, right: Right) =>
    ({ name }: typeof Named.Type, who: Who) =>
      Effect.gen(function* () {
        const hidden = Verdict.deny(`there is no process ${name} you may reach; \`notre processes list\` shows the ones you read`)
        const rows = yield* lookedUp('processes.list', {}, Holders)
        const thread = rows.find(row => row.name === name)?.thread ?? null
        if (thread === null) return options.administers(who) ? Verdict.allow : hidden

        return yield* worst([judge(who, thread, asReader, hidden), judge(who, thread, { operation, right }, hidden)])
      })
  const onProcess = (operation: string, right: Right) => guarded(operation, Named, reaches(operation, right))

  /** Following asks the same again on every change of a right, and ends with the refusal. */
  const stillReaches = checked(Named, reaches('processes.follow', 'approve'))
  const follows = contributeEach({
    select: ({ id }) => id === 'processes.follow',
    build: () => ({
      phase: 'around',
      name: 'rights-processes.follow',
      band: 'policy',
      wrap: next => input =>
        Stream.unwrap(
          Effect.gen(function* () {
            const opened = next(input)
            const inner = Stream.isStream(opened) ? opened : Stream.fromEffect(opened)
            const invocation = yield* CurrentInvocation
            const changes = yield* options.rightsChanges
            const ended = Stream.concat(Stream.succeed(undefined), changes).pipe(
              Stream.runForEach(() =>
                Effect.flatMap(stillReaches(input), verdict =>
                  verdict._tag === 'Deny' ? Effect.fail(options.denied('processes.follow', verdict.reason)) : Effect.void,
                ),
              ),
              Effect.andThen(Effect.never),
              withInvocation(invocation),
            )

            return Stream.interruptWhen(inner, ended)
          }),
        ),
    }),
  })

  /**
   * A name stands for one process of the whole machine, and starting under the name of one that ended goes on in its log.
   * So a name in use is free to its own thread, and to whoever may approve in it.
   */
  const starts = guarded('processes.start', Started, ({ name, thread }, who) =>
    Effect.gen(function* () {
      const steered = yield* calling('processes.start', thread, who, namesNone)
      if (steered._tag !== 'Allow') return steered
      const holder = (yield* lookedUp('processes.list', {}, Holders)).find(row => row.name === name)
      if (holder === undefined || holder.thread === (thread ?? who.invocation.scope.thread ?? null)) return Verdict.allow
      const taken = Verdict.deny(`the process name ${name} cannot be used here; choose another one`)
      if (holder.thread === null) return options.administers(who) ? Verdict.allow : taken
      const verdict = yield* judge(who, holder.thread, { operation: 'processes.start', right: 'approve' }, taken)

      return verdict._tag === 'Allow' ? verdict : taken
    }),
  )

  return [
    starts,
    follows,
    ...['processes.logs', 'processes.follow', 'processes.input', 'processes.resize'].map(id => onProcess(id, 'approve')),
    ...['processes.stop', 'processes.restart'].map(id => onProcess(id, 'steer')),
    guarded('processes.shutdown', Schema.Unknown, (_input, who) => Effect.succeed(options.administers(who) ? Verdict.allow : onlyAdmins)),
  ]
}

/**
 * What the processes and the machine say of a thread's work, narrowed to the threads the caller reads. What a process
 * runs, where, with which values and where its output goes is shown to whoever may approve in its thread. The machine's
 * numbers are everybody's; the folder it measures is not.
 */
export const makeProcessReads = (options: ThreadReadsOptions): ReadonlyArray<EachContribution> => {
  /** How much of a row the caller sees, by the thread that started it. */
  const sightOf = (of: ReadonlyArray<string | null>) =>
    Effect.gen(function* () {
      const known = yield* options.readableIds([...new Set(of.flatMap(thread => thread ?? []))])
      const whole = new Set(yield* Effect.filter([...known], options.approvesIn))
      const administers = yield* options.administers

      return <Row>(row: Row, thread: string | null, veil: (row: Row) => Row): ReadonlyArray<Row> => {
        if (thread === null) return administers ? [row] : []
        if (!known.has(thread)) return []
        return [whole.has(thread) ? row : veil(row)]
      }
    })
  const threadOf = ({ owner }: HostRow) => owner?.thread ?? null
  const hideCommand = (row: HostRow) => ({ ...row, command: redactedArguments })
  const hideRun = (row: HeavyRun) => ({ ...row, workspace: '', command: redactedArguments })
  /** Heavy work says its folder, not its thread. Without the workspaces to tell, it is nobody's, so an owner's or admin's. */
  const workspaces = Effect.gen(function* () {
    const kernel = yield* Kernel

    return yield* options.asLookup(kernel.invokeEncoded('workspaces.list', {})).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Folders)),
      Effect.orElseSucceed((): typeof Folders.Type => []),
    )
  })

  return [
    narrowed(options, 'processes.list', Schema.Unknown, Schema.Array(Process), rows =>
      Effect.map(sightOf(rows.map(({ thread }) => thread)), shown => rows.flatMap(row => shown(row, row.thread, veiled))),
    ),
    // They answer with the process as it is now.
    ...['processes.start', 'processes.stop', 'processes.restart'].map(id =>
      narrowed(
        options,
        id,
        Schema.Unknown,
        Process,
        row => Effect.map(row.thread === null ? options.administers : options.approvesIn(row.thread), whole => (whole ? row : veiled(row))),
        asked => asked,
        'words',
      ),
    ),
    narrowed(options, 'machine.limits', Schema.Unknown, Limits, ({ limits }) =>
      Effect.map(sightOf(limits.flatMap(({ surplus, leftAlone }) => [...surplus, ...leftAlone].map(threadOf))), shown => {
        const cut = (rows: ReadonlyArray<HostRow>) => rows.flatMap(row => shown(row, threadOf(row), hideCommand))

        return { limits: limits.map(limit => ({ ...limit, surplus: cut(limit.surplus), leftAlone: cut(limit.leftAlone) })) }
      }),
    ),
    narrowed(options, 'machine.queue', Schema.Unknown, Queue, answer =>
      Effect.gen(function* () {
        const folders = yield* workspaces
        const threadOfRun = (row: HeavyRun) => threadOfFolder(folders, row.workspace) ?? null
        const shown = yield* sightOf([...answer.slots, ...answer.waiting].map(threadOfRun))
        const cut = (rows: ReadonlyArray<HeavyRun>) => rows.flatMap(row => shown(row, threadOfRun(row), hideRun))

        return {
          ...answer,
          directory: (yield* options.administers) ? answer.directory : '~',
          slots: cut(answer.slots),
          waiting: cut(answer.waiting),
        }
      }),
    ),
    narrowed(options, 'machine.metrics', Schema.Unknown, Metrics, answer =>
      Effect.gen(function* () {
        if (yield* options.administers) return answer
        const { disk, notrecode, threads } = answer
        const known = yield* options.readableIds([
          ...new Set([...threads.map(({ thread }) => thread), ...notrecode.flatMap(({ owner }) => owner.thread ?? [])]),
        ])

        return {
          ...answer,
          disk: atHome(disk),
          notrecode: notrecode.flatMap(row => {
            if (row.owner.thread === null) return [{ ...row, owner: { ...row.owner, label: row.owner.kind } }]
            return known.has(row.owner.thread) ? [row] : []
          }),
          threads: threads.filter(({ thread }) => known.has(thread)),
        }
      }),
    ),
    contributeEach({
      select: ({ id }) => id === 'machine.status',
      build: () => ({
        phase: 'around',
        name: 'words-host.status',
        band: 'policy',
        wrap: next => input =>
          Stream.unwrap(
            Effect.gen(function* () {
              const opened = next(input)
              const inner = Stream.isStream(opened) ? opened : Stream.fromEffect(opened)
              if ((yield* options.readsAll(yield* CurrentInvocation)) || (yield* options.administers)) return inner

              return Stream.mapEffect(inner, reading =>
                Schema.decodeUnknownEffect(Status)(reading).pipe(
                  Effect.orDie,
                  Effect.map(status => ({ ...status, disk: atHome(status.disk) })),
                ),
              )
            }),
          ),
      }),
    }),
  ]
}
