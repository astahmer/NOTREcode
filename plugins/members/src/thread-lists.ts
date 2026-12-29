import { contributeEach, type EachContribution } from '@notrecode/kernel/contribution'
import { OperationDenied } from '@notrecode/kernel/errors'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { redactedArguments, redactedResult } from '@notrecode/threads/contracts'
import { Effect, Option, Schema, Stream } from 'effect'
import { answering, narrowed, rest, type ThreadReadsOptions } from './thread-rows.ts'

const OfThread = Schema.NullOr(Schema.String)
const Limited = Schema.StructWithRest(Schema.Struct({ limit: Schema.optionalKey(Schema.Number) }), rest)
const Entry = Schema.StructWithRest(Schema.Struct({ kind: Schema.String, thread: OfThread, project: OfThread }), rest)
const Timeline = Schema.StructWithRest(
  Schema.Struct({
    entries: Schema.Array(Entry),
    kinds: Schema.Array(Schema.StructWithRest(Schema.Struct({ kind: Schema.String, count: Schema.Number }), rest)),
  }),
  rest,
)
const Mail = Schema.StructWithRest(
  Schema.Struct({ from: Schema.Struct({ id: Schema.String, kind: Schema.String }), fromThread: OfThread, to: Schema.String, thread: OfThread }),
  rest,
)
type Mail = typeof Mail.Type
const MailsInput = Schema.StructWithRest(
  Schema.Struct({ limit: Schema.optionalKey(Schema.Number), ids: Schema.optionalKey(Schema.Array(Schema.String)) }),
  rest,
)
const ById = Schema.StructWithRest(Schema.Struct({ id: Schema.String }), rest)
const FilesInput = Schema.StructWithRest(
  Schema.Struct({ thread: Schema.optionalKey(Schema.String), limit: Schema.optionalKey(Schema.Number), cursor: Schema.optionalKey(Schema.String) }),
  rest,
)
const File = Schema.StructWithRest(
  Schema.Struct({
    id: Schema.String,
    size: Schema.Number,
    createdAt: Schema.Number,
    createdBy: Schema.Struct({ id: Schema.String, kind: Schema.String }),
    thread: OfThread,
  }),
  rest,
)
type File = typeof File.Type
const Files = Schema.Struct({ artifacts: Schema.Array(File), next: OfThread, totalBytes: Schema.Number })
const BacklogInput = Schema.StructWithRest(Schema.Struct({ thread: Schema.optionalKey(Schema.String), limit: Schema.optionalKey(Schema.Number) }), rest)
const ReadyInput = Schema.StructWithRest(Schema.Struct({ id: Schema.optionalKey(Schema.String), limit: Schema.optionalKey(Schema.Number) }), rest)
const Ids = Schema.Array(ById)
const TaskInput = Schema.StructWithRest(Schema.Struct({ task: Schema.String }), rest)
const Item = Schema.StructWithRest(Schema.Struct({ id: Schema.String, project: OfThread }), rest)
const Backlog = Schema.StructWithRest(Schema.Struct({ items: Schema.Array(Item), more: Schema.optionalKey(Schema.Boolean) }), rest)
const decodeBacklog = Schema.decodeUnknownEffect(Backlog)
const decodeItem = Schema.decodeUnknownEffect(Schema.StructWithRest(Schema.Struct({ item: Item }), rest))
const TaskChange = Schema.Union([Schema.TaggedStruct('Subscribed', {}), Schema.TaggedStruct('Changed', { id: Schema.String })])
const Projects = Schema.Struct({
  projects: Schema.Array(
    Schema.StructWithRest(
      Schema.Struct({ path: Schema.String, addedAt: Schema.NullOr(Schema.Number), lastUsedAt: Schema.Number, threads: Schema.Number }),
      rest,
    ),
  ),
})
const Placed = Schema.StructWithRest(Schema.Struct({ thread: OfThread, project: OfThread }), rest)
const Drafts = Schema.Struct({ drafts: Schema.Array(Placed) })
const Boards = Schema.Struct({ boards: Schema.Array(Placed) })
const Work = Schema.Array(Schema.StructWithRest(Schema.Struct({ threadId: OfThread }), rest))
const Watched = Schema.Struct({ threads: Schema.Array(Schema.String) })
const Jobs = Schema.StructWithRest(
  Schema.Struct({
    rows: Schema.Array(
      Schema.StructWithRest(Schema.Struct({ name: Schema.String, command: Schema.String, result: Schema.String, outcome: Schema.String }), rest),
    ),
  }),
  rest,
)

/** The most rows an operation gives in one answer, and how many when nothing asks for more: a limit counts the rows shown. */
const limits = {
  activity: 500,
  mails: { most: 500, usual: 50 },
  files: { most: 200, usual: 50 },
  drafts: { most: 200, usual: 50 },
  goals: { most: 200, usual: 50 },
  plans: { most: 100, usual: 20 },
  items: 1000,
}
const cursorOf = ({ createdAt, id }: File) => `${createdAt}:${id}`

/**
 * A list over many threads shows the rows of the threads its caller reads, and says no number that counts the others. A
 * row of no thread follows the role in its project. A list never refuses a thread it is asked for: it has no rows there.
 * Selected by id: members depends on none of these plugins.
 */
export const makeThreadLists = (options: ThreadReadsOptions): ReadonlyArray<EachContribution> => {
  const projectsRead = (projects: ReadonlyArray<string | null>) =>
    Effect.map(
      Effect.filter([...new Set(projects)], project => options.readsProject(project)),
      read => new Set(read),
    )
  /** The rows the caller reads, each by its thread, or by its project when it has none. */
  const readable = <Row>(rows: ReadonlyArray<Row>, of: (row: Row) => { readonly thread: string | null; readonly project?: string | null }) =>
    Effect.gen(function* () {
      const places = rows.map(row => ({ row, ...of(row) }))
      const known = yield* options.readableIds([...new Set(places.flatMap(({ thread }) => thread ?? []))])
      const read = yield* projectsRead(places.flatMap(({ thread, project = null }) => (thread === null ? [project] : [])))

      return places.flatMap(({ row, thread, project = null }) => ((thread === null ? read.has(project) : known.has(thread)) ? [row] : []))
    })
  const reads = (thread: string) => Effect.map(options.readableIds([thread]), known => known.has(thread))

  /** A mail is read in the thread it went to, else the one it came from; and by the person who wrote it or got it. */
  const readableMails = <Row extends Mail>(mails: ReadonlyArray<Row>) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const person = options.subjectOf(invocation)
      const known = yield* options.readableIds([...new Set(mails.flatMap(({ thread, fromThread }) => [thread ?? [], fromThread ?? []].flat()))])
      const isKnown = (thread: string | null) => thread !== null && known.has(thread)

      return mails.filter(
        ({ from, fromThread, to, thread }) =>
          isKnown(thread ?? fromThread) ||
          (from.kind === 'human' && from.id === person) ||
          to === `human:${person}` ||
          (invocation.scope.thread !== undefined && invocation.scope.thread === fromThread && isKnown(fromThread)),
      )
    })
  const work = (operation: string, { most, usual }: { readonly most: number; readonly usual: number }) =>
    narrowed(
      options,
      operation,
      Limited,
      Work,
      (rows, { limit = usual }) =>
        Effect.map(
          readable(rows, ({ threadId }) => ({ thread: threadId })),
          shown => shown.slice(0, limit),
        ),
      asked => ({ ...asked, limit: most }),
    )

  /** A stream whose elements are told apart by who may read them, by the rights of the moment. */
  const watching = (
    operation: string,
    wrap: <E, R>(
      open: (input: Schema.Json) => Stream.Stream<unknown, E, R>,
      input: Schema.Json,
      invocation: Invocation,
    ) => Stream.Stream<unknown, E, R | Kernel>,
  ): EachContribution =>
    contributeEach({
      select: ({ id }) => id === operation,
      build: () => ({
        phase: 'around',
        name: `filter-${operation}`,
        band: 'policy',
        wrap: next => input =>
          Stream.unwrap(
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const asked = yield* Schema.decodeUnknownEffect(Schema.Json)(input).pipe(Effect.orDie)
              const open = (value: Schema.Json) => {
                const opened = next(value)
                return Stream.isStream(opened) ? opened : Stream.fromEffect(opened)
              }

              return wrap(open, asked, invocation)
            }),
          ),
      }),
    })

  /** Of these items, the ones the caller reads: the board is the installation's, and an item in a project follows that project. */
  const itemsRead = Effect.fn('members read items')(function* (items: ReadonlyArray<typeof Item.Type>) {
    if (!(yield* options.readsProject(null))) return new Set<string>()
    const read = yield* projectsRead(items.map(({ project }) => project))

    return new Set(items.flatMap(({ id, project }) => (project === null || read.has(project) ? [id] : [])))
  })
  const itemOf = (id: string) =>
    Effect.gen(function* () {
      const detail = yield* (yield* Kernel).invokeEncoded('backlog.get', { id }).pipe(Effect.flatMap(decodeItem))

      return [detail.item]
    }).pipe(
      Effect.orElseSucceed(() => []),
      options.asLookup,
    )
  /** The same for rows that name an item without its project. */
  const readableItems = Effect.fn('members read item rows')(function* (rows: typeof Ids.Type) {
    if (rows.length === 0) return rows
    const { items } = yield* (yield* Kernel).invokeEncoded('backlog.list', { limit: limits.items }).pipe(
      Effect.flatMap(decodeBacklog),
      Effect.orElseSucceed(() => ({ items: [] })),
      options.asLookup,
    )
    const listed = new Set(items.map(({ id }) => id))
    const others = yield* Effect.forEach(
      rows.filter(({ id }) => !listed.has(id)),
      ({ id }) => itemOf(id),
      { concurrency: 8 },
    )
    const read = yield* itemsRead([...items, ...others.flat()])

    return rows.filter(({ id }) => read.has(id))
  })
  /** One item, for whoever reads it: to anybody else it does not exist. */
  const oneItem = <I>(operation: string, input: Schema.Codec<I, unknown>, named: (asked: I) => { readonly id: string; readonly noun: string }) =>
    answering(options, operation, input, Schema.Unknown, (run, asked) =>
      Effect.gen(function* () {
        const { id, noun } = named(asked)
        if ((yield* itemsRead(yield* itemOf(id))).size > 0) return yield* run(asked)

        return yield* hidden(operation, id, noun)
      }),
    )
  const hidden = (operationId: string, id: string, noun: string) =>
    new OperationDenied({
      operationId,
      reason: `there is no ${noun} ${id} you may read`,
      by: 'members/access',
      hint: '`notre backlog list` shows the ones you do. An owner or admin of the organization can add you to it.',
    })

  return [
    narrowed(
      options,
      'activity.list',
      Limited,
      Timeline,
      (answer, { limit }) =>
        Effect.map(
          readable(answer.entries, ({ thread, project }) => ({ thread, project })),
          shown => ({
            ...answer,
            entries: shown.slice(0, limit),
            kinds: answer.kinds.map(kind => ({ ...kind, count: shown.filter(entry => entry.kind === kind.kind).length })),
          }),
        ),
      asked => (asked.limit === undefined ? asked : { ...asked, limit: limits.activity }),
    ),

    narrowed(
      options,
      'agents.read',
      MailsInput,
      Schema.Array(Mail),
      (mails, { ids, limit = limits.mails.usual }) => Effect.map(readableMails(mails), shown => (ids === undefined ? shown.slice(0, limit) : shown)),
      asked => (asked.ids === undefined ? { ...asked, limit: limits.mails.most } : asked),
    ),
    // Which mail a short id names depends on who asks, so the answer itself is judged.
    answering(options, 'agents.mail', ById, Mail, (run, asked) =>
      Effect.gen(function* () {
        const mail = yield* run(asked)
        if ((yield* readableMails([mail])).length > 0) return mail

        return yield* new OperationDenied({
          operationId: 'agents.mail',
          reason: `there is no message ${asked.id} you may read`,
          by: 'members/access',
          hint: '`notre agents read` shows the ones you do.',
        })
      }),
    ),
    watching('agents.mail.watch', (open, input, invocation) =>
      open(input).pipe(
        Stream.filterEffect(element =>
          Effect.gen(function* () {
            if (yield* options.readsAll(invocation)) return true
            const mail = Schema.decodeUnknownOption(Mail)(element)

            return Option.isSome(mail) && (yield* readableMails([mail.value])).length > 0
          }).pipe(withInvocation(invocation)),
        ),
      ),
    ),

    // A file of no thread is its maker's. The sizes are added up over the files shown.
    answering(options, 'artifacts.list', FilesInput, Files, (run, asked) =>
      Effect.gen(function* () {
        const person = options.subjectOf(yield* CurrentInvocation)
        const limit = asked.limit ?? limits.files.usual
        const answer = (files: ReadonlyArray<File>, next: string | null) => ({
          artifacts: files,
          next,
          totalBytes: files.reduce((total, { size }) => total + size, 0),
        })
        if (asked.thread !== undefined) {
          if (!(yield* reads(asked.thread))) return answer([], null)
          const { artifacts, next } = yield* run(asked)

          return answer(artifacts, next)
        }
        const shownIn = (files: ReadonlyArray<File>) =>
          Effect.map(options.readableIds([...new Set(files.flatMap(({ thread }) => thread ?? []))]), known =>
            files.filter(({ thread, createdBy }) => (thread === null ? createdBy.id === person : known.has(thread))),
          )
        /** One more than asked for, so that there is a next page only when somebody can read something on it. */
        const collect = (cursor: string | undefined, before: ReadonlyArray<File>): Effect.Effect<ReadonlyArray<File>, unknown, Kernel> =>
          Effect.gen(function* () {
            const page = yield* run({ ...asked, limit: limits.files.most, ...(cursor === undefined ? {} : { cursor }) })
            const files = [...before, ...(yield* shownIn(page.artifacts))]

            return page.next === null || files.length > limit ? files : yield* collect(page.next, files)
          })
        const files = yield* collect(asked.cursor, [])
        const shown = files.slice(0, limit)
        const last = shown.at(-1)

        return answer(shown, files.length > limit && last !== undefined ? cursorOf(last) : null)
      }),
    ),

    // The board is the installation's, not a thread's, and an item in a project is read with that project.
    narrowed(
      options,
      'backlog.list',
      BacklogInput,
      Backlog,
      (answer, { thread, limit = limits.items }) =>
        Effect.gen(function* () {
          if (thread !== undefined && !(yield* reads(thread))) return { ...answer, items: [], more: false }
          const read = yield* itemsRead(answer.items)
          const items = answer.items.filter(({ id }) => read.has(id))

          return { ...answer, items: items.slice(0, limit), more: items.length > limit || (items.length > 0 && answer.more === true) }
        }),
      asked => ({ ...asked, limit: limits.items }),
    ),
    // A task is an item of the board that was published, so both are read by whoever reads the item.
    narrowed(options, 'tasks.list', Schema.Unknown, Ids, readableItems),
    watching('tasks.watch', (open, input, invocation) =>
      open(input).pipe(
        Stream.filterEffect(element =>
          Effect.gen(function* () {
            if (yield* options.readsAll(invocation)) return true
            const change = Schema.decodeUnknownOption(TaskChange)(element)
            if (Option.isNone(change)) return false

            return change.value._tag === 'Subscribed' || (yield* itemsRead(yield* itemOf(change.value.id))).size > 0
          }).pipe(withInvocation(invocation)),
        ),
      ),
    ),
    // Asked for one item it refuses, as an empty answer says that nothing keeps the item from being started.
    answering(options, 'backlog.ready', ReadyInput, Ids, (run, asked) =>
      Effect.gen(function* () {
        const { id, limit = limits.items } = asked
        if (id === undefined) return (yield* readableItems(yield* run({ ...asked, limit: limits.items }))).slice(0, limit)
        if ((yield* itemsRead(yield* itemOf(id))).size > 0) return yield* run(asked)

        return yield* hidden('backlog.ready', id, 'item')
      }),
    ),
    oneItem('backlog.get', ById, ({ id }) => ({ id, noun: 'item' })),
    ...['tasks.get', 'tasks.receipts'].map(operation => oneItem(operation, TaskInput, ({ task }) => ({ id: task, noun: 'task' }))),
    // Its numbers hold the threads the caller reads, so a project used in one of them is known to the caller already.
    narrowed(options, 'projects.list', Schema.Unknown, Projects, ({ projects }) =>
      Effect.map(projectsRead(projects.map(({ path }) => path)), read => ({
        projects: projects.filter(({ path, addedAt, lastUsedAt, threads }) => threads > 0 || lastUsedAt > (addedAt ?? 0) || read.has(path)),
      })),
    ),
    narrowed(
      options,
      'drafts.list',
      Limited,
      Drafts,
      ({ drafts }, { limit = limits.drafts.usual }) =>
        Effect.map(
          readable(drafts, ({ thread, project }) => ({ thread, project })),
          shown => ({ drafts: shown.slice(0, limit) }),
        ),
      asked => ({ ...asked, limit: limits.drafts.most }),
    ),
    narrowed(options, 'whiteboard.list', Limited, Boards, ({ boards }) =>
      Effect.map(
        readable(boards, ({ thread, project }) => ({ thread, project })),
        shown => ({ boards: shown }),
      ),
    ),
    work('goals.list', limits.goals),
    work('plans.list', limits.plans),

    // Followed again over the threads still read each time a right is given or taken.
    watching('delegation.subagentsWatch', (open, input, invocation) =>
      Stream.merge(Stream.make(undefined), options.rightsChanged).pipe(
        Stream.mapEffect(() =>
          Effect.gen(function* () {
            const { threads } = yield* Schema.decodeUnknownEffect(Watched)(input).pipe(Effect.orDie)
            if (yield* options.readsAll(invocation)) return threads
            const known = yield* options.readableIds(threads)

            return threads.filter(thread => known.has(thread))
          }).pipe(withInvocation(invocation)),
        ),
        Stream.changesWith((one, other) => one.length === other.length && one.every((thread, at) => thread === other[at])),
        Stream.switchMap(threads => (threads.length === 0 ? Stream.never : open({ threads }))),
      ),
    ),
    // What a command was and said is a tool's input and answer, shown to whoever may approve it. The operation keeps what
    // each caller read, so it is hidden here again for one whose right was taken since.
    narrowed(options, 'delegation.threadBackgroundJobs', Schema.Struct({ threadId: Schema.String }), Jobs, (answer, { threadId }) =>
      Effect.map(options.approvesIn(threadId), whole =>
        whole
          ? answer
          : {
              ...answer,
              rows: answer.rows.map(row => ({ ...row, name: redactedArguments, command: redactedArguments, result: redactedResult, outcome: redactedResult })),
            },
      ),
    ),
  ]
}
