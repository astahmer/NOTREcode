import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contributeEach } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { membersAdd, membersUpdate, threadsShare, threadsUnshare } from '@notrecode/members/contracts'
import { builtin } from '@notrecode/runtime'
import { redactedArguments } from '@notrecode/threads/contracts'
import { Deferred, Effect, Equal, Fiber, FileSystem, Option, Ref, Schema, Stream } from 'effect'
import { agentOf, alice, bob, boot, type Calls, calls, carol, dave, decodeId, everyone, guest, job, root, sceneWith, type Threads } from './thread-scene.ts'

/** A list over many threads shows the rows of the threads its caller reads, and no number that counts the others. */
const prepare = ({ read }: Calls, threads: Threads) =>
  Effect.gen(function* () {
    for (const [title, { id }] of [
      ['Secret', threads.secret],
      ['Shared', threads.shared],
    ] as const) {
      yield* read(alice, 'goals.create', { threadId: id, objective: `${title} goal`, start: false })
      yield* read(alice, 'plans.start', {
        threadId: id,
        plan: { title: `${title} plan`, steps: [{ key: 'gate', condition: { _tag: 'Approval', reason: 'requested-by-user' } }] },
      })
      yield* read(alice, 'drafts.create', { thread: id, title: `${title} draft` })
      yield* read(alice, 'whiteboard.create', { thread: id, title: `${title} board` })
      yield* read(alice, 'artifacts.put', { thread: id, text: `${title} text`, name: `${title} file` })
      yield* read(agentOf(alice), 'agents.send', { to: `thread:${id}`, body: `${title} mail`, wake: false })
    }
  })
const lists = sceneWith(prepare)
const withLists = { also: ['goals', 'plans', 'drafts', 'whiteboard', 'artifacts', 'agent-mail', 'activity', 'backlog', 'delegation'], inProject: true }
const Files = Schema.Struct({
  artifacts: Schema.Array(Schema.Struct({ name: Schema.NullOr(Schema.String), size: Schema.Number })),
  next: Schema.NullOr(Schema.String),
  totalBytes: Schema.Number,
})
const decodeFiles = Schema.decodeUnknownEffect(Files)
const decodeMails = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String, body: Schema.String })))
const Timeline = Schema.Struct({
  entries: Schema.Array(Schema.Struct({ kind: Schema.String, thread: Schema.NullOr(Schema.String) })),
  kinds: Schema.Array(Schema.Struct({ kind: Schema.String, count: Schema.Number })),
})
const decodeTimeline = Schema.decodeUnknownEffect(Timeline)

const decodeProjects = Schema.decodeUnknownEffect(
  Schema.Struct({
    projects: Schema.Array(Schema.Struct({ path: Schema.String, addedAt: Schema.NullOr(Schema.Number), lastUsedAt: Schema.Number, threads: Schema.Number })),
  }),
)

const Running = Schema.Struct({
  name: Schema.String,
  command: Schema.String,
  cwd: Schema.String,
  log: Schema.String,
  env: Schema.Record(Schema.String, Schema.String),
  status: Schema.String,
})
const decodeRunning = Schema.decodeUnknownEffect(Schema.Array(Running))
const decodeCount = Schema.decodeUnknownEffect(Schema.Struct({ running: Schema.Number, failed: Schema.Number }))
const processOf = (name: string, thread: string | null) => ({
  name,
  command: `serve ${name}`,
  cwd: `/work/${name}`,
  thread,
  env: { STAGE: `${name} stage` },
  ports: { web: 5173 },
  restart: { policy: 'never', maxRestarts: 3 },
  status: 'running',
  pid: 41,
  exitCode: null,
  restarts: 0,
  startedAt: 1,
  updatedAt: 1,
  log: `/logs/${name}.log`,
  note: null,
  terminal: false,
})
type Table = ReadonlyArray<ReturnType<typeof processOf>>
const hostRow = ({ name, thread }: Table[number]) => ({
  pid: 41,
  ppid: 1,
  name,
  command: `serve ${name}`,
  cpuPercent: 1,
  memoryBytes: 1,
  cpuTimeMs: 1,
  owner: { kind: 'supervised', label: name, thread },
  killable: true,
})
const usage = { processes: 1, cpuPercent: 1, memoryBytes: 1 }
const numbers = { host: { name: 'box', platform: 'linux', cores: 8 }, cpuPercent: 5, load: null, memory: null }
const disk = { path: '/home/scratch', totalBytes: 10, availableBytes: 4 }
const limitsOf = (rows: Table) => ({
  limits: [
    {
      command: 'serve',
      max: 1,
      running: rows.length,
      surplus: rows.filter(({ thread }) => thread !== null).map(hostRow),
      leftAlone: rows.filter(({ thread }) => thread === null).map(hostRow),
    },
  ],
})
const metricsOf = (rows: Table) => ({
  ...numbers,
  at: 1,
  disk,
  network: null,
  history: [],
  notrecode: rows.map(row => ({ owner: hostRow(row).owner, ...usage })),
  threads: rows.flatMap(({ name, thread }) => (thread === null ? [] : [{ thread, title: name, ...usage }])),
  unavailable: [],
})
const heavyRun = ({ name }: Table[number]) => ({ pid: 41, since: 1, workspace: `/work/${name}`, command: `check ${name}` })
const queueOf = (rows: Table) => ({
  directory: '/home/scratch/heavy',
  slots: rows.map(heavyRun),
  waiting: rows.map(heavyRun),
  machine: { cores: 8, pressure: false, outcome: 'free', limit: 2 },
})
const workspacesOf = (rows: Table) =>
  rows.flatMap(({ name, thread, cwd }) =>
    thread === null ? [] : [{ thread, project: '/work', name: `thread-${name}`, path: cwd, base: 'main', vcs: 'git', createdAt: 1, repos: [] }],
  )
/** What each operation on a process or on the machine answers here, by the name it was given: nothing is started or ended. */
const answers = (rows: Table, name: string) => {
  const process = rows.find(row => row.name === name) ?? processOf(name, null)

  return new Map<string, Effect.Effect<unknown> | Stream.Stream<unknown>>([
    ['processes.list', Effect.succeed(rows)],
    ['processes.logs', Effect.succeed({ process, text: 'ready', cursor: 5, truncated: false })],
    // It runs on, so what it prints is followed until something else ends that.
    ['processes.follow', Stream.concat(Stream.succeed({ _tag: 'Snapshot', process, text: 'ready', cursor: 5 }), Stream.never)],
    ['processes.start', Effect.succeed(process)],
    ['processes.stop', Effect.succeed(process)],
    ['processes.restart', Effect.succeed(process)],
    ['processes.input', Effect.succeed({})],
    ['processes.resize', Effect.succeed({})],
    ['processes.shutdown', Effect.succeed({ stopped: [] })],
    ['machine.processes', Effect.succeed({ at: 1, scope: 'all', matched: 0, processes: [] })],
    ['machine.limits', Effect.succeed(limitsOf(rows))],
    ['machine.metrics', Effect.succeed(metricsOf(rows))],
    ['machine.queue', Effect.succeed(queueOf(rows))],
    ['workspaces.list', Effect.succeed(workspacesOf(rows))],
    ['machine.status', Stream.succeed({ ...numbers, disk })],
    ['machine.watch', Stream.succeed({ metrics: metricsOf(rows), kept: 0, scope: 'all', matched: 0, pids: [], changed: [], ...limitsOf(rows) })],
  ])
}
const streamed = new Set(['processes.follow', 'machine.status', 'machine.watch'])
const Refused = Schema.Struct({ _tag: Schema.Literals(['OperationDenied', 'ApprovalRequired']), reason: Schema.String })
const decodeNamed = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.String }))
/** `done`, also when only a person's yes is left to ask for, or why the call was refused. */
const outcome = ({ kernel }: Pick<Calls, 'kernel'>, who: Invocation, operation: string, input: Schema.Json) =>
  Effect.gen(function* () {
    // Done is a first output that arrives, not only a stream that opens.
    if (streamed.has(operation)) yield* Stream.runHead(kernel.streamEncoded(operation, input)).pipe(Effect.flatMap(Effect.fromOption))
    else yield* kernel.invokeEncoded(operation, input)
  }).pipe(
    withInvocation(who),
    Effect.match({
      onSuccess: () => 'done',
      onFailure: error =>
        Option.match(Schema.decodeUnknownOption(Refused)(error), {
          onNone: () => 'failed',
          onSome: ({ _tag, reason }) => (_tag === 'ApprovalRequired' ? 'done' : reason),
        }),
    }),
  )
/** What names one process, by what its caller needs in the thread that started it. */
const reading = [
  ['processes.logs', {}],
  ['processes.follow', {}],
] as const
const steering = [
  ['processes.stop', {}],
  ['processes.restart', {}],
] as const
const typing = [
  ['processes.input', { data: 'q' }],
  ['processes.resize', { size: { cols: 80, rows: 24 } }],
] as const
/** A machine whose processes are the ones a case names, once it knows its threads. */
const withProcesses = (table: Ref.Ref<Table>) => ({
  also: ['processes', 'processes-supervisor', 'host-monitor'],
  own: [
    builtin({
      id: 'fixture-processes',
      description: 'What runs.',
      enabledByDefault: true,
      config: Schema.Struct({}),
      plugins: () => [
        definePlugin({
          id: 'fixture-processes',
          version: '1.0.0',
          setup: Effect.succeed([
            contributeEach({
              select: ({ id }) => answers([], '').has(id),
              build: ({ id }) => ({
                phase: 'around',
                name: 'fixture-processes',
                wrap: () => input => {
                  const name = Option.match(decodeNamed(input), { onNone: () => '', onSome: named => named.name })
                  const answered = Effect.map(Ref.get(table), rows => answers(rows, name).get(id))
                  if (streamed.has(id)) return Stream.unwrap(Effect.map(answered, answer => (Stream.isStream(answer) ? answer : Stream.empty)))

                  return Effect.flatMap(answered, answer => (Effect.isEffect(answer) ? answer : Effect.die(`${id} answers a stream`)))
                },
              }),
            }),
          ]),
        }),
      ],
    }),
  ],
})

/** Ends every `tasks.watch` after its first two changes, so a caller who is told of none of them is known to have been told of none. */
const twoChanges = builtin({
  id: 'fixture-two-changes',
  description: 'Two changes, then the end.',
  enabledByDefault: true,
  config: Schema.Struct({}),
  plugins: () => [
    definePlugin({
      id: 'fixture-two-changes',
      version: '1.0.0',
      setup: Effect.succeed([
        contributeEach({
          select: ({ id }) => id === 'tasks.watch',
          build: () => ({
            phase: 'around',
            name: 'fixture-two-changes',
            wrap: next => input => {
              const changes = next(input)
              return Stream.isStream(changes) ? Stream.take(changes, 3) : changes
            },
          }),
        }),
      ]),
    }),
  ],
})

// The first case pays the cold start of the runtime, which took over 10 s on a busy worker (2026-12-26).
describe('a list shows the rows of the threads its caller reads', { timeout: 30_000 }, () => {
  it.live('goals, plans, drafts, boards, files and mails', () =>
    boot(
      Effect.gen(function* () {
        const { said, secret, shared } = yield* lists
        for (const { name, reads, who } of everyone)
          for (const [title, { id }] of [
            ['Secret', secret],
            ['Shared', shared],
          ] as const) {
            const calls: ReadonlyArray<readonly [string, Schema.Json, string]> = [
              ['goals.list', {}, 'goal'],
              ['goals.list', { threadId: id }, 'goal'],
              ['plans.list', {}, 'plan'],
              ['plans.list', { threadId: id }, 'plan'],
              ['drafts.list', {}, 'draft'],
              ['drafts.list', { thread: id }, 'draft'],
              ['whiteboard.list', {}, 'board'],
              ['whiteboard.list', { thread: id }, 'board'],
              ['artifacts.list', {}, 'file'],
              ['artifacts.list', { thread: id }, 'file'],
              ['agents.read', { box: 'all', thread: id }, 'mail'],
            ]
            for (const [operation, input, words] of calls) {
              const answer = yield* said(who, operation, input)
              // An agent’s boxes hold its own mails alone, whatever its person reads.
              const own = operation === 'agents.read' && who.participant.kind === 'agent'
              if (!own)
                assert.strictEqual(answer.includes(`${title} ${words}`), reads.includes(title), `${name}: ${operation} ${JSON.stringify(input)} of ${title}`)
              if (!reads.includes(title)) assert.notInclude(answer, id, `${name}: ${operation} names ${title}`)
            }
          }
      }),
      withLists,
    ),
  )

  it.live('a limit counts the rows shown, and the sizes are those of the files shown', () =>
    boot(
      Effect.gen(function* () {
        const { read, shared } = yield* lists
        // Newer rows of the thread nobody else reads come first in every list.
        const all = yield* read(root, 'artifacts.list', {}).pipe(Effect.flatMap(decodeFiles))
        const shown = yield* read(bob, 'artifacts.list', { limit: 1 }).pipe(Effect.flatMap(decodeFiles))
        assert.deepStrictEqual(
          shown.artifacts.map(({ name }) => name),
          ['Shared file'],
        )
        assert.strictEqual(shown.next, null)
        assert.strictEqual(shown.totalBytes, shown.artifacts[0]?.size)
        assert.isBelow(shown.totalBytes, all.totalBytes)
        const named = yield* read(bob, 'artifacts.list', { thread: shared.id }).pipe(Effect.flatMap(decodeFiles))
        assert.strictEqual(named.totalBytes, shown.totalBytes)
        for (const operation of ['goals.list', 'plans.list', 'drafts.list'])
          assert.include(JSON.stringify(yield* read(bob, operation, { limit: 1 })), 'Shared', operation)
      }),
      withLists,
    ),
  )

  it.live('files are paged over the ones shown', () =>
    boot(
      Effect.gen(function* () {
        const { read, shared } = yield* lists
        for (const name of ['second', 'third']) yield* read(alice, 'artifacts.put', { thread: shared.id, text: name, name })
        const page = (cursor: string | null) =>
          read(bob, 'artifacts.list', { limit: 2, ...(cursor === null ? {} : { cursor }) }).pipe(Effect.flatMap(decodeFiles))
        const first = yield* page(null)
        const second = yield* page(first.next)
        assert.lengthOf(first.artifacts, 2)
        assert.isNotNull(first.next)
        assert.sameMembers(
          [...first.artifacts, ...second.artifacts].map(({ name }) => name),
          ['Shared file', 'second', 'third'],
        )
        assert.isNull(second.next)
      }),
      withLists,
    ),
  )

  it.live('one mail, and the timeline with its numbers', () =>
    boot(
      Effect.gen(function* () {
        const { read, said, secret, shared } = yield* lists
        const mails = yield* read(root, 'agents.read', { box: 'all' }).pipe(Effect.flatMap(decodeMails))
        for (const { name, reads, who } of everyone) {
          if (who.participant.kind === 'human')
            for (const { id, body } of mails) {
              const may = reads.some(title => body.startsWith(title))
              assert.strictEqual((yield* said(who, 'agents.mail', { id })).includes(body), may, `${name}: ${body}`)
            }
          const answer = yield* said(who, 'activity.list', { limit: 500 })
          if (answer === 'OperationDenied') continue
          const { entries, kinds } = yield* read(who, 'activity.list', { limit: 500 }).pipe(Effect.flatMap(decodeTimeline))
          for (const [title, { id }] of [
            ['Secret', secret],
            ['Shared', shared],
          ] as const)
            if (!reads.includes(title)) assert.notInclude(answer, id, `${name}: activity.list names ${title}`)
          if (who !== root)
            for (const { kind, count } of kinds) assert.strictEqual(count, entries.filter(entry => entry.kind === kind).length, `${name}: ${kind}`)
        }
      }),
      withLists,
    ),
  )

  it.live('the board of the installation is read by its members, and by nobody through a thread they do not read', () =>
    boot(
      Effect.gen(function* () {
        const { read, said, secret } = yield* lists
        yield* read(alice, 'backlog.create', { title: 'Sweep the hall' })
        for (const { name, who } of everyone)
          assert.strictEqual((yield* said(who, 'backlog.list')).includes('Sweep the hall'), !['no organization', 'guest'].includes(name), name)
        assert.include(yield* said(bob, 'backlog.list', { thread: secret.id }), '"items":[]')
        yield* read(alice, 'backlog.create', { title: 'Polish the floor' })
        assert.include(yield* said(alice, 'backlog.list', { limit: 1 }), '"more":true')
        assert.include(
          yield* said(bob, 'backlog.list', { thread: secret.id, limit: 1 }),
          '"more":false',
          'a cut answer says nothing about items a member may not see',
        )
      }),
      withLists,
    ),
  )

  it.live('an item and a published task are read by whoever reads the board of the installation', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* lists
        const { read, said } = made
        const { id } = yield* read(alice, 'backlog.create', { title: 'Sweep the hall' }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))),
        )
        yield* read(alice, 'tasks.publish', { item: id, verification: { _tag: 'Command', command: 'true' } })
        const readers = [
          ...everyone.map(({ name, who }) => ({ name, who, reads: !['no organization', 'guest'].includes(name) })),
          { name: 'job', who: job, reads: true },
        ]
        for (const { name, who, reads } of readers) {
          for (const list of ['tasks.list', 'backlog.ready']) assert.strictEqual((yield* said(who, list)).includes('Sweep the hall'), reads, `${name}: ${list}`)
          for (const [operation, named] of [
            ['tasks.get', 'task'],
            ['tasks.receipts', 'task'],
            ['backlog.get', 'id'],
            ['backlog.ready', 'id'],
          ] as const) {
            const known = yield* outcome(made, who, operation, { [named]: id })
            const unknown = yield* outcome(made, who, operation, { [named]: 'zzzz' })
            assert.strictEqual(known === 'done', reads, `${name}: ${operation}`)
            if (!reads) assert.strictEqual(known.replaceAll(id, 'zzzz'), unknown, `${name}: ${operation}`)
          }
        }
      }),
      { ...withLists, also: [...withLists.also, 'task-collab'] },
    ),
  )

  it.live('projects, and the items and tasks of a project, are read by whoever reads that project', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* lists
        const { read, said } = made
        const fs = yield* FileSystem.FileSystem
        const folder = Effect.flatMap(fs.makeTempDirectoryScoped({ prefix: 'notrecode-projects-' }), each => fs.realPath(each))
        const [common, studio, visited] = yield* Effect.all([folder, folder, folder])
        yield* read(root, 'orgs.create', { id: 'studio' })
        // dave is in both organizations, carol in this one alone.
        for (const participant of ['carol', 'dave']) yield* read(root, 'members.add', { org: 'studio', participant, role: 'member' })
        for (const project of [studio, visited]) yield* read(root, 'orgs.projects.add', { org: 'studio', project })
        for (const path of [common, studio]) yield* read(root, 'projects.add', { path })
        // Known from its thread alone.
        yield* read(carol, 'threads.create', { title: 'Visit', project: visited })
        const quiet = yield* read(alice, 'threads.create', { title: 'Quiet', project: common }).pipe(Effect.flatMap(decodeId))
        yield* read(alice, 'threads.unshare', { thread: quiet.id })

        const itemIn = (title: string, project: string, parent?: string) =>
          read(root, 'backlog.create', { title, project, ...(parent === undefined ? {} : { parent }) }).pipe(Effect.flatMap(decodeId))
        const door = yield* itemIn('Paint the door', common)
        const stage = yield* itemIn('Paint the stage', studio, door.id)
        for (const { id } of [door, stage]) yield* read(root, 'tasks.publish', { item: id, verification: { _tag: 'Command', command: 'true' } })

        const nobody = { projects: [], items: [] }
        const all = { projects: [common, studio, visited], items: [door, stage] }
        const readers = [
          { name: 'owner', who: root, ...all },
          { name: 'job', who: job, ...all },
          { name: 'member of both', who: dave, ...all },
          { name: 'agent of a member of both', who: agentOf(dave), ...all },
          { name: 'member of one', who: alice, projects: [common], items: [door] },
          { name: 'viewer', who: bob, projects: [common], items: [door] },
          { name: 'member of the other', who: carol, projects: [studio, visited], items: [] },
          { name: 'guest', who: guest, ...nobody },
        ]
        for (const { name, who, projects, items } of readers) {
          const shown = yield* read(who, 'projects.list', { images: false }).pipe(Effect.flatMap(decodeProjects))
          assert.sameMembers(
            shown.projects.map(({ path }) => path).filter(path => [common, studio, visited].includes(path)),
            projects,
            `${name}: projects.list`,
          )
          const counted = shown.projects.find(({ path }) => path === common)
          if (counted !== undefined) {
            const readsQuiet = [root, job, alice].includes(who)
            assert.strictEqual(counted.threads, readsQuiet ? 1 : 0, `${name}: how many threads`)
            if (!readsQuiet) assert.strictEqual(counted.lastUsedAt, counted.addedAt, `${name}: when it was used`)
          }
          for (const [title, item] of [
            ['Paint the door', door],
            ['Paint the stage', stage],
          ] as const) {
            const reads = items.includes(item)
            for (const list of ['backlog.list', 'backlog.ready', 'tasks.list'])
              assert.strictEqual((yield* said(who, list)).includes(title), reads, `${name}: ${list} of ${title}`)
            for (const [operation, named] of [
              ['tasks.get', 'task'],
              ['tasks.receipts', 'task'],
              ['backlog.get', 'id'],
              ['backlog.ready', 'id'],
            ] as const) {
              const known = yield* outcome(made, who, operation, { [named]: item.id })
              const unknown = yield* outcome(made, who, operation, { [named]: 'zzzz' })
              assert.strictEqual(known === 'done', reads, `${name}: ${operation} of ${title}`)
              if (!reads) assert.strictEqual(known.replaceAll(item.id, 'zzzz'), unknown, `${name}: ${operation} of ${title}`)
            }
          }
        }
        // A limit counts the items shown.
        for (const operation of ['backlog.list', 'backlog.ready']) assert.include(yield* said(alice, operation, { limit: 1 }), 'Paint the door', operation)
      }).pipe(Effect.provide(NodeServices.layer)),
      { ...withLists, also: [...withLists.also, 'task-collab'] },
    ),
  )

  it.live('a change of a task is told to whoever reads its item, and the joined work list names it to nobody else', () =>
    boot(
      Effect.gen(function* () {
        const { kernel, read, said } = yield* lists
        const fs = yield* FileSystem.FileSystem
        const studio = yield* Effect.flatMap(fs.makeTempDirectoryScoped({ prefix: 'notrecode-projects-' }), each => fs.realPath(each))
        yield* read(root, 'orgs.create', { id: 'studio' })
        yield* read(root, 'members.add', { org: 'studio', participant: 'dave', role: 'member' })
        yield* read(root, 'orgs.projects.add', { org: 'studio', project: studio })
        yield* read(root, 'projects.add', { path: studio })
        const stage = yield* read(root, 'backlog.create', { title: 'Paint the stage', project: studio }).pipe(Effect.flatMap(decodeId))
        const door = yield* read(root, 'backlog.create', { title: 'Paint the door' }).pipe(Effect.flatMap(decodeId))

        const readers = [
          { name: 'owner', who: root, items: [stage, door] },
          { name: 'member with the project', who: dave, items: [stage, door] },
          { name: 'member without the project', who: alice, items: [door] },
          { name: 'agent of a member without the project', who: agentOf(alice), items: [door] },
          { name: 'guest', who: guest, items: [] },
        ]
        const told = yield* Effect.forEach(readers, ({ who }) =>
          Effect.gen(function* () {
            const subscribed = yield* Deferred.make<void>()
            const changes = yield* kernel.streamEncoded('tasks.watch', {}).pipe(
              Stream.tap(() => Deferred.succeed(subscribed, undefined)),
              Stream.runCollect,
              withInvocation(who),
              Effect.forkScoped,
            )
            yield* Deferred.await(subscribed)

            return changes
          }),
        )
        for (const { id } of [stage, door]) yield* read(root, 'tasks.publish', { item: id, verification: { _tag: 'Command', command: 'true' } })

        for (const { name, who, items } of readers)
          for (const input of [{}, { source: 'task-collab' }]) {
            const answer = yield* said(who, 'workstream.rows', input)
            for (const item of [stage, door])
              assert.strictEqual(answer.includes(item.id), items.includes(item), `${name}: workstream.rows ${JSON.stringify(input)} of ${item.id}`)
            assert.strictEqual(answer.includes('Shared task ·'), items.length > 0, `${name}: the state of a task`)
          }
        for (const [at, { name, items }] of readers.entries()) {
          const changes = told[at]
          assert.isDefined(changes)
          assert.deepStrictEqual(
            [...(yield* Fiber.join(changes))],
            [{ _tag: 'Subscribed' }, ...items.map(({ id }) => ({ _tag: 'Changed', id }))],
            `${name}: tasks.watch`,
          )
        }
      }).pipe(Effect.provide(NodeServices.layer)),
      { ...withLists, also: [...withLists.also, 'task-collab'], own: [twoChanges] },
    ),
  )

  it.live('a server job that acts for nobody sees every row, and one that acts for a person sees the person’s', () =>
    boot(
      Effect.gen(function* () {
        const { said } = yield* lists
        const forDave = { ...job, participant: { ...job.participant, onBehalfOf: dave.participant } }
        // A plan's row is made from its run, which such a job is refused, so it lists none.
        for (const operation of ['goals.list', 'drafts.list', 'whiteboard.list', 'artifacts.list']) {
          assert.include(yield* said(job, operation), 'Secret', operation)
          const narrowed = yield* said(forDave, operation)
          assert.notInclude(narrowed, 'Secret', operation)
          assert.include(narrowed, 'Shared', operation)
        }
      }),
      withLists,
    ),
  )

  it.live('mails and subagents that are followed come and go with the right to read their thread', () =>
    boot(
      Effect.gen(function* () {
        const { kernel, read, secret, shared } = yield* lists
        const heard = yield* Ref.make<ReadonlyArray<string>>([])
        const follow = (operation: string, input: Schema.Json, until: string) =>
          Effect.gen(function* () {
            const started = yield* Deferred.make<void>()
            const done = yield* kernel.streamEncoded(operation, input).pipe(
              Stream.map(element => JSON.stringify(element)),
              Stream.tap(element =>
                Effect.andThen(
                  Ref.update(heard, all => [...all, element]),
                  Deferred.succeed(started, undefined),
                ),
              ),
              Stream.takeUntil(element => element.includes(until)),
              Stream.runCollect,
              withInvocation(bob),
              Effect.forkScoped,
            )

            return { started, done }
          })
        const subagents = yield* follow('delegation.subagentsWatch', { threads: [secret.id, shared.id] }, secret.id)
        // The first state holds the thread bob reads; the other one follows once it is shared.
        yield* Deferred.await(subagents.started)
        assert.isTrue((yield* Ref.get(heard)).every(element => element.includes(shared.id) && !element.includes(secret.id)))
        yield* kernel.invoke(threadsShare, { thread: secret.id, with: 'bob', rights: ['read'] }).pipe(withInvocation(alice))
        yield* Fiber.join(subagents.done)

        const [first] = yield* read(root, 'agents.read', { box: 'all', thread: shared.id }).pipe(Effect.flatMap(decodeMails))
        assert.isDefined(first)
        const mail = yield* follow('agents.mail.watch', { id: first?.id ?? '' }, 'Shared mail')
        yield* Fiber.join(mail.done)
      }),
      withLists,
    ),
  )

  it.live('processes: those of the threads the caller reads, and what one runs to whoever may approve there', () =>
    Effect.gen(function* () {
      const table = yield* Ref.make<Table>([])
      yield* boot(
        Effect.gen(function* () {
          const { kernel, read, said, secret, shared } = yield* lists
          yield* Ref.set(table, [processOf('Secret', secret.id), processOf('Shared', shared.id), processOf('Nobody', null)])
          yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'erin', role: 'admin' }).pipe(withInvocation(root))
          const running = (who: Invocation) => read(who, 'processes.list').pipe(Effect.flatMap(decodeRunning))
          const erin = human('erin')
          const admins = new Set(['owner', 'admin', 'job'])
          const approving = new Set(['owner', 'admin', 'job', 'creator', 'member', 'agent of a member'])
          for (const { name, reads, who } of [
            ...everyone,
            { name: 'admin', who: erin, reads: ['Secret', 'Shared'] },
            { name: 'job', who: job, reads: ['Secret', 'Shared'] },
          ]) {
            const rows = yield* running(who)
            assert.deepStrictEqual(
              rows.map(row => row.name),
              [...reads, ...(admins.has(name) ? ['Nobody'] : [])],
              name,
            )
            for (const row of rows) {
              const whole = approving.has(name)
              const { command, cwd, env, log } = processOf(row.name, null)
              assert.deepStrictEqual(
                { command: row.command, cwd: row.cwd, env: row.env, log: row.log },
                whole ? { command, cwd, env, log } : { command: redactedArguments, cwd: '', env: {}, log: '' },
                `${name}: ${row.name}`,
              )
              assert.strictEqual(row.status, 'running')
            }
            const count = yield* read(who, 'processes.count').pipe(Effect.flatMap(decodeCount))
            assert.strictEqual(count.running, rows.length, `${name}: the count is of the rows shown`)
            assert.strictEqual((yield* said(who, 'machine.processes')) === 'OperationDenied', !admins.has(name), `${name}: machine.processes`)
          }
          // The right to approve there shows a guest the whole row, and that of no other thread.
          yield* kernel.invoke(threadsShare, { thread: shared.id, with: 'guest:inv_a:*', rights: ['read', 'approve'] }).pipe(withInvocation(root))
          const [own, ...others] = yield* running(guest)
          assert.deepStrictEqual([own?.command, own?.env, others.length], ['serve Shared', { STAGE: 'Shared stage' }, 0])
          assert.strictEqual(yield* said(guest, 'machine.processes'), 'OperationDenied')
        }),
        { ...withLists, also: [...withLists.also, ...withProcesses(table).also], own: withProcesses(table).own },
      )
    }),
  )

  it.live('without an organization, processes are whole for the people of the installation and a guest reads those of its thread', () =>
    Effect.gen(function* () {
      const table = yield* Ref.make<Table>([])
      yield* boot(
        Effect.gen(function* () {
          const { kernel, read, said, threadOf } = yield* calls
          const secret = yield* threadOf(alice, 'Secret')
          const shared = yield* threadOf(alice, 'Shared')
          yield* kernel.invoke(threadsShare, { thread: shared.id, with: 'guest:inv_a:*', rights: ['read'] }).pipe(withInvocation(root))
          const all = [processOf('Secret', secret.id), processOf('Shared', shared.id), processOf('Nobody', null)]
          yield* Ref.set(table, all)
          for (const who of [root, agentOf(root), carol]) {
            assert.deepStrictEqual(yield* read(who, 'processes.list', {}), all)
            assert.notStrictEqual(yield* said(who, 'machine.processes'), 'OperationDenied')
          }
          const rows = yield* read(guest, 'processes.list', {}).pipe(Effect.flatMap(decodeRunning))
          assert.deepStrictEqual(rows, [{ name: 'Shared', command: redactedArguments, cwd: '', log: '', env: {}, status: 'running' }])
          assert.strictEqual(yield* said(guest, 'machine.processes'), 'OperationDenied')
        }),
        withProcesses(table),
      )
    }),
  )

  it.live('one process: its output and its keys to whoever may approve in its thread, its run to whoever may steer there', () =>
    Effect.gen(function* () {
      const table = yield* Ref.make<Table>([])
      yield* boot(
        Effect.gen(function* () {
          const made = yield* lists
          const { kernel, read, secret, shared } = made
          yield* Ref.set(table, [processOf('Secret', secret.id), processOf('Shared', shared.id), processOf('Nobody', null), processOf('Gone', 'thr_gone')])
          yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'erin', role: 'admin' }).pipe(withInvocation(root))
          const forDave: Invocation = { ...job, participant: { ...job.participant, onBehalfOf: dave.participant } }
          const all = ['Secret', 'Shared', 'Nobody']
          const wrong: Array<string> = []
          const cases: ReadonlyArray<{
            readonly name: string
            readonly who: Invocation
            readonly acts: ReadonlyArray<string>
            readonly knows: ReadonlyArray<string>
          }> = [
            { name: 'owner', who: root, acts: [...all, 'Gone', 'Unknown'], knows: [] },
            { name: 'job', who: job, acts: [...all, 'Gone', 'Unknown'], knows: [] },
            { name: 'admin', who: human('erin'), acts: all, knows: [] },
            { name: 'creator', who: alice, acts: ['Secret', 'Shared'], knows: [] },
            { name: 'member', who: dave, acts: ['Shared'], knows: [] },
            { name: 'agent of a member', who: agentOf(dave), acts: ['Shared'], knows: [] },
            { name: 'job of a member', who: forDave, acts: ['Shared'], knows: [] },
            { name: 'viewer', who: bob, acts: [], knows: ['Shared'] },
            { name: 'agent of a viewer', who: agentOf(bob), acts: [], knows: ['Shared'] },
            { name: 'no organization', who: carol, acts: [], knows: [] },
            { name: 'guest', who: guest, acts: [], knows: ['Shared'] },
          ]
          for (const { name, who, acts, knows } of cases) {
            for (const [operation, input] of [...reading, ...steering, ...typing]) {
              const on = (process: string) => outcome(made, who, operation, { ...input, name: process })
              const unknown = yield* on('Unknown')
              for (const process of [...all, 'Gone']) {
                const said = yield* on(process)
                const label = `${name}: ${operation} ${process}`
                if ((said === 'done') !== acts.includes(process) || said === 'failed') wrong.push(`${label} → ${said}`)
                // One the caller may not know of is answered as one that does not exist; one it reads says which right is missing.
                const alike = said.replaceAll(process, 'X') === unknown.replaceAll('Unknown', 'X')
                if (said !== 'done' && unknown !== 'done' && alike === knows.includes(process)) wrong.push(`${label} → ${said}, unknown → ${unknown}`)
              }
            }
            const ends = yield* outcome(made, who, 'processes.shutdown', { confirm: true })
            if ((ends === 'done') !== ['owner', 'job', 'admin'].includes(name)) wrong.push(`${name}: processes.shutdown → ${ends}`)
          }
          assert.deepStrictEqual(wrong, [])
          const share = (rights: ReadonlyArray<'read' | 'steer' | 'approve'>) =>
            kernel.invoke(threadsShare, { thread: shared.id, with: 'guest:inv_a:*', rights: [...rights] }).pipe(withInvocation(root))
          const may = (operations: ReadonlyArray<readonly [string, Record<string, Schema.Json>]>) =>
            Effect.forEach(operations, ([operation, input]) =>
              Effect.map(outcome(made, guest, operation, { ...input, name: 'Shared' }), said => said === 'done'),
            )
          yield* share(['read', 'approve'])
          assert.deepStrictEqual(
            [yield* may([...reading, ...typing]), yield* may(steering)],
            [
              [true, true, true, true],
              [false, false],
            ],
          )
          yield* kernel.invoke(threadsUnshare, { thread: shared.id, with: 'guest:inv_a:*' }).pipe(withInvocation(root))
          yield* share(['read', 'steer'])
          assert.deepStrictEqual(
            [yield* may([...reading, ...typing]), yield* may(steering)],
            [
              [false, false, false, false],
              [true, true],
            ],
          )
          // What it runs stays with whoever may approve there, also in the answer to a change.
          for (const [operation] of steering) {
            const { command, cwd, env, log } = yield* read(guest, operation, { name: 'Shared' }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Running)))
            assert.deepStrictEqual({ command, cwd, env, log }, { command: redactedArguments, cwd: '', env: {}, log: '' }, operation)
            const whole = yield* read(dave, operation, { name: 'Shared' }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Running)))
            assert.strictEqual(whole.command, 'serve Shared', operation)
          }
        }),
        { ...withLists, also: [...withLists.also, ...withProcesses(table).also], own: withProcesses(table).own },
      )
    }),
  )

  it.live('following a process ends with the right to read what it prints, and goes on for whoever keeps it', () =>
    Effect.gen(function* () {
      const table = yield* Ref.make<Table>([])
      yield* boot(
        Effect.gen(function* () {
          const { kernel, secret, shared } = yield* lists
          yield* Ref.set(table, [processOf('Secret', secret.id), processOf('Shared', shared.id), processOf('Nobody', null)])
          yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'erin', role: 'admin' }).pipe(withInvocation(root))
          yield* kernel.invoke(threadsShare, { thread: shared.id, with: 'guest:inv_a:*', rights: ['read', 'approve'] }).pipe(withInvocation(root))
          /** Follows from the first output on; joining says how it ended, or that it is still open after a while. */
          const follows = (who: Invocation, name: string) =>
            Effect.gen(function* () {
              const opened = yield* Deferred.make<void>()
              const fiber = yield* kernel.streamEncoded('processes.follow', { name }).pipe(
                Stream.runForEach(() => Deferred.succeed(opened, undefined)),
                withInvocation(who),
                Effect.match({
                  onSuccess: () => 'ended',
                  onFailure: error => Option.match(Schema.decodeUnknownOption(Refused)(error), { onNone: () => 'failed', onSome: ({ _tag }) => _tag }),
                }),
                Effect.forkScoped,
              )
              yield* Deferred.await(opened)

              return fiber
            })
          const outcomeOf = (fiber: Fiber.Fiber<string>) =>
            Fiber.join(fiber).pipe(Effect.timeoutOption('5 seconds'), Effect.map(Option.getOrElse(() => 'open')))
          const kept = yield* Effect.forEach([root, alice, dave], who => follows(who, 'Shared'))
          const guests = yield* follows(guest, 'Shared')
          const admins = yield* Effect.forEach(['Secret', 'Nobody'], name => follows(human('erin'), name))

          yield* kernel.invoke(threadsUnshare, { thread: shared.id, with: 'guest:inv_a:*' }).pipe(withInvocation(root))
          const guestEnded = yield* outcomeOf(guests)
          yield* kernel.invoke(membersUpdate, { org: 'acme', participant: 'erin', role: 'member' }).pipe(withInvocation(root))
          const adminsEnded = yield* Effect.forEach(admins, outcomeOf, { concurrency: 'unbounded' })

          assert.deepStrictEqual([guestEnded, ...adminsEnded], ['OperationDenied', 'OperationDenied', 'OperationDenied'])
          assert.deepStrictEqual(
            kept.map(fiber => fiber.pollUnsafe()),
            [undefined, undefined, undefined],
          )
        }).pipe(Effect.scoped),
        { ...withLists, also: [...withLists.also, ...withProcesses(table).also], own: withProcesses(table).own },
      )
    }),
  )

  it.live('a name in use is taken for whoever may not approve in the thread that uses it, also once its process ended', () =>
    Effect.gen(function* () {
      const table = yield* Ref.make<Table>([])
      yield* boot(
        Effect.gen(function* () {
          const made = yield* lists
          const { kernel, secret, shared } = made
          const names = ['New', 'Shared', 'Secret', 'Ended', 'Nobody', 'Gone']
          yield* Ref.set(table, [
            processOf('Shared', shared.id),
            processOf('Secret', secret.id),
            { ...processOf('Ended', secret.id), status: 'stopped' },
            processOf('Nobody', null),
            processOf('Gone', 'thr_gone'),
          ])
          yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'erin', role: 'admin' }).pipe(withInvocation(root))
          yield* kernel.invoke(threadsShare, { thread: shared.id, with: 'guest:inv_a:*', rights: ['read', 'steer', 'approve'] }).pipe(withInvocation(root))
          const startsAs = (who: Invocation) =>
            Effect.forEach(names, name => {
              const taken = `the process name ${name} cannot be used here; choose another one`
              return Effect.map(outcome(made, who, 'processes.start', { name, command: 'serve', thread: shared.id }), said => (said === taken ? 'taken' : said))
            })
          const [done, taken] = ['done', 'taken']
          assert.deepStrictEqual(yield* startsAs(root), [done, done, done, done, done, done])
          assert.deepStrictEqual(yield* startsAs(human('erin')), [done, done, done, done, done, taken])
          assert.deepStrictEqual(yield* startsAs(alice), [done, done, done, done, taken, taken])
          for (const who of [dave, agentOf(dave), guest])
            assert.deepStrictEqual(yield* startsAs(who), [done, done, taken, taken, taken, taken], who.participant.id)
          // What an ended process printed stays under its name, so reading its thread is not enough to take it over.
          yield* kernel.invoke(threadsShare, { thread: secret.id, with: 'dave', rights: ['read'] }).pipe(withInvocation(alice))
          assert.deepStrictEqual(yield* startsAs(dave), [done, done, taken, taken, taken, taken])
        }),
        { ...withLists, also: [...withLists.also, ...withProcesses(table).also], own: withProcesses(table).own },
      )
    }),
  )

  it.live('the machine: its numbers to everyone, what names a process, a thread or a folder to whoever may read that', () =>
    Effect.gen(function* () {
      const table = yield* Ref.make<Table>([])
      yield* boot(
        Effect.gen(function* () {
          const made = yield* lists
          const { kernel, read, secret, shared } = made
          const rows = [processOf('Secret', secret.id), processOf('Shared', shared.id), processOf('Nobody', null)]
          yield* Ref.set(table, rows)
          yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'erin', role: 'admin' }).pipe(withInvocation(root))
          // Compared at the end, so a failure names every answer that differs.
          const answered: Array<readonly [string, unknown]> = []
          const expected: Array<readonly [string, unknown]> = []
          const admins = new Set(['owner', 'admin', 'job'])
          const approving = new Set(['owner', 'admin', 'job', 'creator', 'member', 'agent of a member'])
          for (const { name, reads, who } of [
            ...everyone,
            { name: 'admin', who: human('erin'), reads: ['Secret', 'Shared'] },
            { name: 'job', who: job, reads: ['Secret', 'Shared'] },
          ]) {
            const admin = admins.has(name)
            const readable = rows.filter(row => reads.includes(row.name))
            const command = (row: Table[number]) => (approving.has(name) ? `serve ${row.name}` : redactedArguments)
            const whole = metricsOf(rows)
            const shownDisk = admin ? disk : { ...disk, path: '~' }
            const status = yield* kernel.streamEncoded('machine.status', {}).pipe(Stream.runHead, withInvocation(who))
            answered.push(
              [`${name}: machine.limits`, yield* read(who, 'machine.limits')],
              [`${name}: machine.metrics`, yield* read(who, 'machine.metrics')],
              [`${name}: machine.queue`, yield* read(who, 'machine.queue')],
              [`${name}: machine.status`, Option.getOrUndefined(status)],
              [`${name}: machine.watch`, (yield* outcome(made, who, 'machine.watch', {})) === 'done'],
            )
            const limit = {
              command: 'serve',
              max: 1,
              running: 3,
              surplus: readable.map(row => ({ ...hostRow(row), command: command(row) })),
              leftAlone: admin ? [hostRow(processOf('Nobody', null))] : [],
            }
            const runs = readable.map(row => (approving.has(name) ? heavyRun(row) : { ...heavyRun(row), workspace: '', command: redactedArguments }))
            const narrowed = {
              ...whole,
              disk: shownDisk,
              notrecode: [
                ...readable.map(row => ({ owner: hostRow(row).owner, ...usage })),
                { owner: { kind: 'supervised', label: 'supervised', thread: null }, ...usage },
              ],
              threads: readable.map(row => ({ thread: row.thread, title: row.name, ...usage })),
            }
            expected.push(
              [`${name}: machine.limits`, { limits: [limit] }],
              [`${name}: machine.metrics`, admin ? whole : narrowed],
              [`${name}: machine.queue`, admin ? queueOf(rows) : { ...queueOf([]), directory: '~', slots: runs, waiting: runs }],
              [`${name}: machine.status`, { ...numbers, disk: shownDisk }],
              [`${name}: machine.watch`, admin],
            )
          }
          const differs = expected.flatMap((row, at) => (Equal.equals(row, answered[at]) ? [] : [row[0]]))
          assert.deepStrictEqual(differs, [])
        }),
        { ...withLists, also: [...withLists.also, ...withProcesses(table).also], own: withProcesses(table).own },
      )
    }),
  )

  it.live('without an organization, a process and the machine are open to the people of the installation, and to a guest by its thread', () =>
    Effect.gen(function* () {
      const table = yield* Ref.make<Table>([])
      yield* boot(
        Effect.gen(function* () {
          const made = yield* calls
          const { kernel, read, threadOf } = made
          const secret = yield* threadOf(alice, 'Secret')
          const shared = yield* threadOf(alice, 'Shared')
          const rows = [processOf('Secret', secret.id), processOf('Shared', shared.id), processOf('Nobody', null)]
          yield* Ref.set(table, rows)
          const all: ReadonlyArray<readonly [string, Schema.Json]> = [
            ...[...reading, ...steering, ...typing].flatMap(([operation, input]) => rows.map(({ name }) => [operation, { ...input, name }] as const)),
            ['processes.shutdown', { confirm: true }],
            ['machine.watch', {}],
          ]
          for (const who of [root, agentOf(root), carol]) {
            for (const [operation, input] of all) assert.strictEqual(yield* outcome(made, who, operation, input), 'done', operation)
            assert.deepStrictEqual(yield* read(who, 'machine.limits'), limitsOf(rows))
            assert.deepStrictEqual(yield* read(who, 'machine.metrics'), metricsOf(rows))
          }
          yield* kernel.invoke(threadsShare, { thread: shared.id, with: 'guest:inv_a:*', rights: ['read', 'approve'] }).pipe(withInvocation(root))
          const done: Array<string> = []
          for (const [operation, input] of all) {
            const name = Option.match(decodeNamed(input), { onNone: () => '', onSome: named => named.name })
            if ((yield* outcome(made, guest, operation, input)) === 'done') done.push(`${operation} ${name}`)
          }
          assert.deepStrictEqual(
            done,
            [...reading, ...typing].map(([operation]) => `${operation} Shared`),
          )
        }),
        withProcesses(table),
      )
    }),
  )
})
