import { assert, describe, it } from '@effect/vitest'
import { contributeEach } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { builtin } from '@notrecode/runtime'
import { threadsArchive, threadsDelete } from '@notrecode/threads/contracts'
import { Effect, Schema } from 'effect'
import { threadsShare } from '../src/contracts.ts'
import { agentOf, alice, bob, boot, type Calls, carol, dave, decodeId, guest, job, reviewsOf, root, sceneWith, type Threads } from './thread-scene.ts'

/**
 * What changes a thread's plan, its wake-ups, its workspace, its asks or its reviews needs the right to do so in that
 * thread, also when the call names a trigger, an ask or a review instead of the thread.
 */
const commit = '0'.repeat(40)
const decodeCaptured = Schema.decodeUnknownEffect(Schema.Struct({ proposed: Schema.NonEmptyArray(Schema.Struct({ id: Schema.String })) }))
const wake = (threadId: string, message = 'go on') => ({ _tag: 'Wake', threadId, message })
const daily = { type: 'timer', config: { every: '1d' } }
const listing = { _tag: 'Invoke', operation: 'threads.list', input: {} }
const forDave: Invocation = { ...job, participant: { ...job.participant, onBehalfOf: dave.participant } }

/** An ask and a review on each thread, before anyone's rights count. */
const prepare = (made: Calls, threads: Threads) =>
  Effect.gen(function* () {
    const reviews = yield* reviewsOf(made, threads, { inProject: true })
    const askOf = (thread: string, text: string) =>
      made.read(root, 'workstream.asks.capture', { thread, messages: [{ seq: 1, text }], apply: true }).pipe(
        Effect.flatMap(decodeCaptured),
        Effect.map(({ proposed }) => proposed[0].id),
      )
    const secret = { review: reviews.Secret, ask: yield* askOf(threads.secret.id, 'Please paint the secret door green') }
    const shared = { review: reviews.Shared, ask: yield* askOf(threads.shared.id, 'Please move the shared table outside') }

    return { secret, shared }
  })
const scene = sceneWith(prepare)
type Scene = Effect.Success<typeof scene>

interface On {
  readonly id: string
  readonly trigger: string
  readonly review: string
  readonly ask: string
}
const on = (made: Scene, title: 'secret' | 'shared'): On => ({ ...made[title], ...made.prepared[title] })

type Call = readonly [operation: string, input: Schema.Json]
/** Each change by the right it needs in the thread. The ones that end something come last. */
const steering = ({ id, trigger, ask }: On): ReadonlyArray<Call> => [
  ['todos.write', { threadId: id, todos: [{ content: 'Step', status: 'pending' }] }],
  ['wake.me', { threadId: id, on: 'timer', every: '2h', message: 'again' }],
  ['triggers.create', { name: 'Daily', enabled: false, source: daily, action: wake(id) }],
  ['triggers.update', { id: trigger, name: 'Renamed' }],
  ['triggers.disable', { id: trigger }],
  ['triggers.enable', { id: trigger }],
  ['triggers.runNow', { id: trigger, dryRun: true }],
  ['workspaces.create', { thread: id }],
  ['workspaces.snapshot', { thread: id, message: 'chore: keep' }],
  ['workspaces.repairBase', { thread: id }],
  ['workspaces.stack', { bookmark: 'stack/one', units: [{ thread: id }] }],
  ['workspaces.stackDrop', { thread: id, bookmark: 'stack/one' }],
  ['workstream.link', { threadId: id, nodes: ['abcd2345'] }],
  ['workstream.unlink', { threadId: id, nodes: ['abcd2345'] }],
  ['workstream.asks.capture', { thread: id, messages: [{ seq: 2, text: 'Please sweep the floor too' }] }],
  ['workstream.asks.subject', { id: ask, subject: 'the colour' }],
  ['workstream.asks.merge', { id: ask, into: ask }],
  ['workstream.asks.built', { id: ask }],
  ['workstream.asks.close', { id: ask, words: 'fine', by: 'owner' }],
  ['workstream.asks.export', { ids: [ask] }],
  ['triggers.remove', { id: trigger, confirm: true }],
]
const approving = ({ id, review }: On): ReadonlyArray<Call> => [
  ['workspaces.integrate', { thread: id }],
  ['workspaces.landReady', { thread: id, checkedCommit: commit }],
  ['workspaces.stackLand', { thread: id, revision: 'none' }],
  ['landing.enqueue', { thread: id }],
  ['integrations.enqueue', { thread: id }],
  ['integrations.dismiss', { thread: id }],
  ['reviews.requestChanges', { reviewId: review, text: 'once more' }],
  ['reviews.reject', { reviewId: review }],
  ['reviews.accept', { reviewId: review }],
]
const managing = ({ id }: On): ReadonlyArray<Call> => [['workspaces.remove', { thread: id, confirm: true }]]
const commenting = ({ review }: On): ReadonlyArray<Call> => [['reviews.comment', { reviewId: review, file: 'plan.txt', line: 1, body: 'why?' }]]
const viewing = ({ id }: On): ReadonlyArray<Call> => [['reviews.markViewed', { threadId: id, files: [{ path: 'plan.txt', hunkHash: 'none' }], viewed: true }]]

const refused = (made: Scene, who: Invocation, all: ReadonlyArray<Call>, expected: boolean, name: string) =>
  Effect.forEach(
    all,
    ([operation, input]) =>
      Effect.map(made.said(who, operation, input), answer => {
        assert.notStrictEqual(answer, 'InvalidInput', `${name}: ${operation} was never asked`)
        assert.strictEqual(answer === 'OperationDenied', expected, `${name}: ${operation} → ${answer}`)
      }),
    { discard: true },
  )
const withQueue = { also: ['integration-queue'], inProject: true }
/** A supervisor that starts nothing and answers as if it had. */
const withStarts = {
  also: ['processes'],
  own: [
    builtin({
      id: 'fixture-starts',
      description: 'Starts nothing.',
      enabledByDefault: true,
      config: Schema.Struct({}),
      plugins: () => [
        definePlugin({
          id: 'fixture-starts',
          version: '1.0.0',
          setup: Effect.succeed([
            contributeEach({
              select: ({ id }) => id === 'processes.start',
              build: () => ({ phase: 'around', name: 'fixture-starts', wrap: () => () => Effect.succeed(started) }),
            }),
          ]),
        }),
      ],
    }),
  ],
}
const started = {
  name: 'web',
  command: 'serve',
  cwd: '/work',
  thread: null,
  env: {},
  ports: {},
  restart: { policy: 'never', maxRestarts: 3 },
  status: 'running',
  pid: 41,
  exitCode: null,
  restarts: 0,
  startedAt: 1,
  updatedAt: 1,
  log: '/logs/web.log',
  note: null,
  terminal: false,
}

/** Files that are never written: the answer says they were. */
const withWrites = {
  also: ['tools'],
  own: [
    builtin({
      id: 'fixture-writes',
      description: 'Writes nothing.',
      enabledByDefault: true,
      config: Schema.Struct({}),
      plugins: () => [
        definePlugin({
          id: 'fixture-writes',
          version: '1.0.0',
          setup: Effect.succeed([
            contributeEach({
              select: ({ id }) => id === 'fs.write',
              build: () => ({ phase: 'around', name: 'fixture-writes', wrap: () => () => Effect.succeed({ path: 'plan.txt', bytes: 4, created: true }) }),
            }),
          ]),
        }),
      ],
    }),
  ],
}

describe('a change to a thread needs the right to make it there', () => {
  it.live('whoever cannot read the thread changes nothing of it', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const secret = on(made, 'secret')
        const all = [steering, approving, managing, commenting, viewing].flatMap(of => of(secret))
        for (const [name, who] of [
          ['member', dave],
          ['viewer', bob],
          ['agent of a member', agentOf(dave)],
          ['job of a member', forDave],
          ['no organization', carol],
          ['guest', guest],
        ] as const)
          yield* refused(made, who, all, true, name)
      }),
      withQueue,
    ),
  )

  it.live('whoever only reads it changes nothing of it either, and marks a file as seen', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const shared = on(made, 'shared')
        for (const [name, who] of [
          ['viewer', bob],
          ['guest', guest],
        ] as const) {
          yield* refused(
            made,
            who,
            [steering, approving, managing, commenting].flatMap(of => of(shared)),
            true,
            name,
          )
          yield* refused(made, who, viewing(shared), false, name)
        }
      }),
      withQueue,
    ),
  )

  it.live('a member who may steer, approve and manage it does', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const shared = on(made, 'shared')
        yield* refused(
          made,
          dave,
          [viewing, commenting, steering, approving, managing].flatMap(of => of(shared)),
          false,
          'member',
        )
      }),
      withQueue,
    ),
  )

  it.live('its creator, the owner and a server job that acts for nobody are not held back', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const secret = on(made, 'secret')
        // An answer to a review stays a person's, and a new workspace first reads the thread as whoever makes it.
        yield* refused(
          made,
          job,
          [
            ...steering(secret).filter(([operation]) => !['triggers.remove', 'workspaces.create'].includes(operation)),
            ...approving(secret).filter(([operation]) => !operation.startsWith('reviews.')),
          ],
          false,
          'job',
        )
        yield* refused(
          made,
          alice,
          [viewing, commenting, steering, approving, managing].flatMap(of => of(secret)),
          false,
          'creator',
        )
        yield* refused(
          made,
          root,
          [steering, approving, managing].flatMap(of => of(on(made, 'shared'))),
          false,
          'owner',
        )
      }),
      withQueue,
    ),
  )

  it.live('an agent plans and wakes itself in its own thread when its person may', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const { read, said, secret, shared } = made
        const within = (who: Invocation, thread: string): Invocation => ({ ...who, scope: { ...who.scope, thread } })
        const own: ReadonlyArray<Call> = [['wake.me', { on: 'timer', every: '2h', message: 'again' }]]
        yield* refused(made, within(agentOf(dave), shared.id), own, false, 'agent of a member')
        yield* refused(made, within(agentOf(root), secret.id), own, false, 'agent of the owner')
        yield* refused(made, within(agentOf(alice), secret.id), own, false, 'agent of the creator')
        yield* refused(made, within(agentOf(bob), shared.id), own, true, 'agent of a viewer')
        // Its own thread opens no other one.
        yield* refused(made, within(agentOf(dave), shared.id), steering(on(made, 'secret')), true, 'agent of a member')
        const { id } = yield* read(root, 'triggers.create', { name: 'Hers', enabled: false, source: daily, action: wake(secret.id) }).pipe(
          Effect.flatMap(decodeId),
        )
        assert.strictEqual(yield* said(within(agentOf(dave), shared.id), 'triggers.enable', { id }), 'OperationDenied')
      }),
      { inProject: true },
    ),
  )

  it.live('a process starts for a thread its caller may steer, the calling one when it names none', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const { secret, shared } = made
        const within = (who: Invocation, thread: string): Invocation => ({ ...who, scope: { ...who.scope, thread } })
        const start = (thread?: string): Call => ['processes.start', { name: 'web', command: 'serve', ...(thread === undefined ? {} : { thread }) }]
        for (const [name, who, secretRefused, sharedRefused, noneRefused] of [
          ['owner', root, false, false, false],
          ['job', job, false, false, false],
          ['creator', alice, false, false, true],
          ['member', dave, true, false, true],
          ['agent of a member', agentOf(dave), true, false, true],
          ['job of a member', forDave, true, false, true],
          ['viewer', bob, true, true, true],
          ['no organization', carol, true, true, true],
          ['guest', guest, true, true, true],
        ] as const) {
          yield* refused(made, who, [start(secret.id)], secretRefused, `${name}, secret`)
          yield* refused(made, who, [start(shared.id)], sharedRefused, `${name}, shared`)
          yield* refused(made, who, [start()], noneRefused, `${name}, no thread`)
          yield* refused(made, within(who, secret.id), [start()], secretRefused, `${name}, from secret`)
          yield* refused(made, within(who, shared.id), [start()], sharedRefused, `${name}, from shared`)
        }
        yield* refused(made, dave, [start('thr_gone')], true, 'member, a thread that is gone')
        yield* refused(made, job, [start('thr_gone')], false, 'job, a thread that is gone')
      }),
      { ...withStarts, inProject: true },
    ),
  )

  it.live('a file is written in a named thread by whoever may steer it, and in a turn’s own thread as its approvals say', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const { secret, shared } = made
        const within = (who: Invocation, thread: string): Invocation => ({ ...who, scope: { ...who.scope, thread } })
        const write = (thread?: string): Call => ['fs.write', { path: 'plan.txt', content: 'plan', ...(thread === undefined ? {} : { thread }) }]
        for (const [name, who, secretRefused, sharedRefused, noneRefused] of [
          ['owner', root, false, false, false],
          ['job', job, false, false, false],
          ['creator', alice, false, false, true],
          ['member', dave, true, false, true],
          ['agent of a member', agentOf(dave), true, false, true],
          ['viewer', bob, true, true, true],
          ['no organization', carol, true, true, true],
          ['guest', guest, true, true, true],
        ] as const) {
          yield* refused(made, who, [write(secret.id)], secretRefused, `${name}, secret`)
          yield* refused(made, who, [write(shared.id)], sharedRefused, `${name}, shared`)
          yield* refused(made, who, [write()], noneRefused, `${name}, no thread`)
        }
        yield* refused(made, within(agentOf(dave), shared.id), [write()], false, 'agent of a member, in its own thread')
      }),
      { ...withWrites, inProject: true },
    ),
  )

  it.live('a goal still arms its own trigger for whoever may steer the thread', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const { read, said, shared } = made
        const goal = yield* read(dave, 'goals.create', { threadId: shared.id, objective: 'Tidy the shared table', start: false }).pipe(Effect.flatMap(decodeId))
        const sources = () => said(root, 'triggers.list', { source: 'goal.turns' })
        assert.include(yield* sources(), shared.id)
        yield* refused(
          made,
          dave,
          [
            ['goals.pause', { id: goal.id }],
            ['goals.resume', { id: goal.id }],
          ],
          false,
          'member',
        )
      }),
      { also: ['goals'], inProject: true },
    ),
  )

  it.live('a trigger needs the right to steer where it acts, and to read what it watches', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const { read, said, secret, shared } = made
        const create = (source: Schema.Json, action: Schema.Json): Call => ['triggers.create', { name: 'New', enabled: false, source, action }]
        const watching = (threadId: string) => ({ type: 'thread', config: { threadId } })
        const filled = { _tag: 'Invoke', operation: 'runs.get', input: { runId: '{{event.data.runId}}' } }
        yield* refused(made, dave, [create(watching(shared.id), wake(shared.id)), create(watching(shared.id), filled)], false, 'member')
        yield* refused(
          made,
          dave,
          [
            create(watching(secret.id), wake(shared.id)),
            create(watching(shared.id), wake(secret.id)),
            create(watching(secret.id), filled),
            create(daily, { _tag: 'Steps', steps: [wake(shared.id), wake(secret.id)] }),
            create(daily, { _tag: 'Signal', event: 'go', runId: 'run_nobody_knows' }),
            create(daily, listing),
            create({ type: 'run', config: { kind: 'agent.turn' } }, filled),
            ['wake.me', { threadId: shared.id, on: 'thread', target: secret.id, message: 'again' }],
          ],
          true,
          'member',
        )
        yield* refused(made, root, [create(daily, listing), create(daily, { _tag: 'Signal', event: 'go', runId: 'run_nobody_knows' })], false, 'owner')
        // A trigger moves to no thread its editor may not steer, and one that acts there is not theirs to move away.
        const { id: hers } = yield* read(root, 'triggers.create', { name: 'Hers', enabled: false, source: daily, action: wake(secret.id) }).pipe(
          Effect.flatMap(decodeId),
        )
        const { id: ours } = yield* read(dave, 'triggers.create', { name: 'Ours', enabled: false, source: daily, action: wake(shared.id) }).pipe(
          Effect.flatMap(decodeId),
        )
        assert.strictEqual(yield* said(dave, 'triggers.update', { id: hers, action: wake(shared.id) }), 'OperationDenied')
        assert.strictEqual(yield* said(dave, 'triggers.update', { id: ours, action: wake(secret.id) }), 'OperationDenied')
        assert.include(yield* said(dave, 'triggers.update', { id: ours, name: 'Ours again' }), 'Ours again')
        assert.strictEqual(yield* said(dave, 'triggers.enable', { id: 'trg_none' }), 'OperationFailed', 'the operation itself says there is none')
      }),
      { inProject: true },
    ),
  )

  it.live('an ask is changed by who may steer every thread it is linked to', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const { prepared, read, secret, shared } = made
        const between = prepared.shared.ask
        yield* read(root, 'workstream.link', { threadId: secret.id, nodes: [between] })
        const own = prepared.secret.ask
        yield* refused(
          made,
          dave,
          [
            ['workstream.asks.subject', { id: between, subject: 'the table' }],
            ['workstream.asks.merge', { id: between, into: own }],
            ['workstream.link', { threadId: shared.id, nodes: [own] }],
            ['workstream.start', { nodes: [own] }],
            ['workstream.start', { nodes: ['abcd2345', own] }],
            ['workstream.asks.export', {}],
          ],
          true,
          'member',
        )
        yield* refused(made, alice, [['workstream.asks.subject', { id: between, subject: 'the table' }]], false, 'creator')
        yield* read(root, 'workstream.unlink', { threadId: secret.id, nodes: [between] })
        yield* refused(made, dave, [['workstream.asks.subject', { id: between, subject: 'the table' }]], false, 'member')
        yield* refused(made, dave, [['workstream.asks.subject', { id: 'zzzz2345', subject: 'none' }]], false, 'an id no file holds')
      }),
      { inProject: true },
    ),
  )

  it.live('a thread is started on an ask by who may queue in the project and read every thread it is linked to', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const { kernel, prepared, said, secret } = made
        const start: Call = ['workstream.start', { nodes: [prepared.secret.ask] }]
        yield* refused(made, dave, [start], true, 'a member who does not read it')
        yield* kernel.invoke(threadsShare, { thread: secret.id, with: 'dave', rights: ['read'] }).pipe(withInvocation(root))
        yield* refused(made, dave, [['workstream.unlink', { threadId: secret.id, nodes: [prepared.secret.ask] }]], true, 'a member who only reads it')
        assert.include(yield* said(dave, ...start), 'threadId', 'reading it is enough to start one’s own')
        yield* refused(made, bob, [['workstream.start', { nodes: [prepared.shared.ask] }]], true, 'a viewer, who may not queue')
      }),
      { inProject: true },
    ),
  )

  it.live('what is left of a deleted thread is the owner’s to change', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const { kernel, shared } = made
        yield* kernel.invoke(threadsArchive, { thread: shared.id }).pipe(withInvocation(root))
        yield* kernel.invoke(threadsDelete, { threads: [shared.id], confirm: true }).pipe(withInvocation(root))
        const all = [steering, approving, managing, commenting, viewing].flatMap(of => of(on(made, 'shared')))
        for (const who of [alice, dave, bob, agentOf(dave), carol, guest]) yield* refused(made, who, all, true, who.participant.id)
      }),
      withQueue,
    ),
  )

  it.live('what holds for a whole project or queue is an admin’s to change', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const whole: ReadonlyArray<Call> = [
          ['workspaces.autoLand', { project: '/nowhere', enabled: true }],
          ['integrations.move', { id: 'none', before: 'other' }],
        ]
        for (const [name, who] of [
          ['member', dave],
          ['viewer', bob],
          ['guest', guest],
        ] as const)
          yield* refused(made, who, whole, true, name)
        yield* refused(made, root, whole, false, 'owner')
      }),
      withQueue,
    ),
  )

  it.live('the work files of a project are changed by whoever may do work in it, and looked at by whoever reads it', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const looking: ReadonlyArray<Call> = [['workstream.sync', { from: '2026-01-01' }]]
        const changing: ReadonlyArray<Call> = [
          ['workstream.items.move', { id: 'abcd2345', target: 'abcd2346', edge: 'before' }],
          ['workstream.sync', { from: '2026-01-01', dryRun: false }],
        ]
        yield* refused(made, bob, looking, false, 'viewer')
        for (const [name, who] of [
          ['viewer', bob],
          ['no organization', carol],
          ['guest', guest],
        ] as const)
          yield* refused(made, who, changing, true, name)
        for (const [name, who] of [
          ['no organization', carol],
          ['guest', guest],
        ] as const)
          yield* refused(made, who, looking, true, name)
        for (const [name, who] of [
          ['member', dave],
          ['agent of a member', agentOf(dave)],
          ['owner', root],
          ['job', job],
        ] as const)
          yield* refused(made, who, [...looking, ...changing], false, name)
      }),
      withQueue,
    ),
  )
})
