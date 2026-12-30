import { assert, describe, it } from '@effect/vitest'
import { contributeEach } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { membersAdd, threadsShare, threadsUnshare } from '@notrecode/members/contracts'
import { builtin } from '@notrecode/runtime'
import { awaitEvent, runKind, WaitOutcome } from '@notrecode/runs'
import { messagesSend, threadsCreate, threadsLink } from '@notrecode/threads/contracts'
import { Deferred, Effect, Exit, Fiber, Option, Queue, Schema, Stream } from 'effect'
import { agentOf, alice, bob, boot, type Calls, carol, dave, guest, job, root, scene, sceneWith, type Threads } from './thread-scene.ts'

/**
 * What a thread did, changed and holds is read by whoever reads the thread, also when the call names a goal, a plan, a
 * run or a folder instead of it.
 */
const commit = '0'.repeat(40)
const forDave: Invocation = { ...job, participant: { ...job.participant, onBehalfOf: dave.participant } }
const within = (who: Invocation, thread: string): Invocation => ({ ...who, scope: { ...who.scope, thread } })
const decodeId = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))
const decodePlan = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String, runId: Schema.String }))
const gate = { title: 'Ship it', steps: [{ key: 'gate', condition: { _tag: 'Approval', reason: 'requested-by-user' } }] }

type Call = readonly [operation: string, input: Schema.Json]

/** Every call answered otherwise than expected. An answer that is not the guard's is the operation's own: it was let through. */
const refused = (made: Calls, who: Invocation, all: ReadonlyArray<Call>, expected: boolean, name: string) =>
  Effect.gen(function* () {
    const answers = yield* Effect.forEach(all, ([operation, input]) => Effect.map(made.said(who, operation, input), answer => ({ operation, answer })))
    const wrong = answers.filter(({ answer }) => answer === 'InvalidInput' || answer === 'ResolutionError' || (answer === 'OperationDenied') !== expected)
    assert.deepStrictEqual(wrong, [], name)
  })
const strangers = [
  ['member', dave],
  ['agent of a member', agentOf(dave)],
  ['job of a member', forDave],
  ['viewer', bob],
  ['no organization', carol],
  ['guest', guest],
] as const

const prepare = ({ read }: Calls, threads: Threads) => {
  const of = (id: string) =>
    Effect.gen(function* () {
      const goal = yield* read(alice, 'goals.create', { threadId: id, objective: 'Tidy the table', start: false }).pipe(Effect.flatMap(decodeId))
      const plan = yield* read(alice, 'plans.start', { threadId: id, plan: gate }).pipe(Effect.flatMap(decodePlan))

      const checkpoint = yield* read(alice, 'checkpoints.create', { threadId: id }).pipe(Effect.flatMap(decodeId))

      return { id, goal: goal.id, plan: plan.id, run: plan.runId, checkpoint: checkpoint.id }
    })
  return Effect.all({ secret: of(threads.secret.id), shared: of(threads.shared.id) })
}
const content = sceneWith(prepare)
interface On {
  readonly id: string
  readonly goal: string
  readonly plan: string
  readonly run: string
  readonly checkpoint: string
}

/** The reads that answer once, by what they name. */
const reading = ({ id, goal, plan, run }: On): ReadonlyArray<Call> => [
  ['catchUp.recap', { threadId: id }],
  ['browser.snapshot', { threadId: id }],
  ['browser.screenshot', { threadId: id }],
  ['browser.console', { threadId: id }],
  ['browser.drawn', { threadId: id, viewer: 'panel', number: 0, size: 1, sharp: false }],
  ['browser.network', { threadId: id }],
  ['browser.status', { threadId: id }],
  ['browser.tabs', { threadId: id }],
  ['checkpoints.list', { threadId: id }],
  ['checkpoints.diff', { threadId: id, since: { message: 'none' } }],
  ['checkpoints.diff', { since: { turn: run } }],
  ['checks.runs', { threadId: id }],
  ['checks.get', { threadId: id, callId: 'none' }],
  ['delegation.activity', { threadId: id }],
  ['delegation.callSubagents', { threadId: id }],
  ['delegation.pageTurnChildren', { threadId: id, runIds: [run] }],
  ['delegation.turnChildren', { threadId: id, runId: run }],
  ['delegation.threadBackgroundJobs', { threadId: id }],
  ['delegation.threadSubagents', { threadId: id }],
  ['delegation.unresolved', { threadId: id }],
  ['goals.get', { threadId: id }],
  ['goals.get', { id: goal }],
  ['plans.get', { threadId: id }],
  ['plans.get', { id: plan }],
  ['plans.fromTodos', { threadId: id }],
  ['handoff.brief', { threadId: id }],
  ['sharedPanels.get', { thread: id }],
  ['runs.replay', { runId: run }],
  ['shareLinks.preview', { thread: id }],
  ['thread.pullRequest.list', { thread: id }],
  ['threads.subscriptions', { thread: id }],
  ['turns.summary', { threadId: id }],
  ['ui.contextCards', { threadId: id }],
  ['ui.statusItems', { threadId: id }],
  ['ui.threadBands', { threadId: id }],
  ['ui.threadBands', { threadId: id, part: 'bands' }],
  ['ui.threadBands', { threadId: id, part: 'cards' }],
  ['fs.checkImages', { thread: id, paths: ['a.png'] }],
  ['fs.download', { thread: id, path: 'a.txt' }],
  ['fs.list', { thread: id }],
  ['fs.mentions', { thread: id }],
  ['fs.readImage', { thread: id, path: 'a.png' }],
  ['fs.readImage', { thread: id, path: 'a.png', revision: commit }],
  ['fs.readText', { thread: id, path: 'a.txt' }],
  ['vcs.log', { thread: id }],
  ['vcs.show', { thread: id, revision: '@' }],
  ['vcs.diff', { thread: id, revision: '@' }],
  ['vcs.file', { thread: id, revision: '@', path: 'a.txt' }],
  ['vcs.resolveSource', { source: { _tag: 'ChangeSet', thread: id } }],
  ['vcs.snapshot', { source: { _tag: 'Revision', thread: id, revision: '@' }, side: 'head' }],
  ['code.definition', { source: { _tag: 'ChangeSet', thread: id }, side: 'head', path: 'a.ts', line: 1, col: 1 }],
  ['code.hover', { source: { _tag: 'ChangeSet', thread: id }, side: 'head', path: 'a.ts', line: 1, col: 1 }],
  ['code.references', { source: { _tag: 'ChangeSet', thread: id }, side: 'head', path: 'a.ts', line: 1, col: 1 }],
  ['code.outline', { source: { _tag: 'ChangeSet', thread: id }, side: 'head', path: 'a.ts' }],
]
/** These change something for the thread, so reading it is not enough. */
const steering = ({ id, checkpoint }: On): ReadonlyArray<Call> => [
  ['checkpoints.rewind', { checkpointId: checkpoint, confirm: true }],
  ['vcs.pullRequest.refs', { thread: id, number: 1 }],
  ['vcs.snapshot.release', { commitId: commit, owner: { thread: id, by: 'panel' } }],
]
const withContent = {
  also: [
    'goals',
    'plans',
    'project-checks',
    'checkpoints',
    'delegation',
    'notreui',
    'shared-panels',
    'code-viewer',
    'code-intel',
    'catch-up',
    'handoff',
    'share-links',
    'agent-browser',
    'thread-notify',
    'tools',
    'ui-host',
  ],
  inProject: true,
  // Off until somebody shares.
  settings: { 'share-links': {} },
}

// The first case pays the cold start of the runtime, which took over 10 s on a busy worker (2026-12-26).
describe('what a thread did, changed and holds follows the right to read it', { timeout: 30_000 }, () => {
  // One person each: every call is asked for real.
  for (const [name, who] of strangers)
    it.live(`whoever cannot read the thread gets none of it: ${name}`, () =>
      boot(
        Effect.gen(function* () {
          const made = yield* content
          yield* refused(made, who, [...reading(made.prepared.secret), ...steering(made.prepared.secret)], true, name)
        }),
        withContent,
      ),
    )

  for (const [name, who] of [
    ['viewer', bob],
    ['guest', guest],
  ] as const)
    it.live(`whoever only reads it gets all of it and changes nothing: ${name}`, () =>
      boot(
        Effect.gen(function* () {
          const made = yield* content
          yield* refused(made, who, reading(made.prepared.shared), false, name)
          yield* refused(made, who, steering(made.prepared.shared), true, name)
        }),
        withContent,
      ),
    )

  it.live('a member who may steer it does, and so does a server job that acts for nobody', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* content
        const { secret, shared } = made.prepared
        yield* refused(made, dave, steering(shared), false, 'member')
        const byJobs = new Set(['checks.runs', 'checks.get', 'goals.get', 'vcs.log', 'vcs.diff', 'vcs.resolveSource', 'vcs.snapshot'])
        yield* refused(made, job, [...reading(secret).filter(([operation]) => byJobs.has(operation)), ...steering(secret)], false, 'job')
      }),
      withContent,
    ),
  )

  it.live('a call that names no thread is decided on the calling one', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* content
        const { secret, shared } = made.prepared
        const own: ReadonlyArray<Call> = [
          ['goals.get', {}],
          ['plans.get', {}],
          ['threads.subscriptions', {}],
          ['checks.runs', {}],
          ['checks.get', { callId: 'none' }],
          ['delegation.activity', {}],
          ['delegation.unresolved', {}],
          ['fs.list', {}],
          ['vcs.log', {}],
        ]
        yield* refused(made, within(agentOf(dave), shared.id), own, false, 'agent of a member')
        yield* refused(made, within(agentOf(dave), secret.id), own, true, 'agent in a thread its person does not read')
        // An id nobody holds is the operation's to answer.
        const unknown: ReadonlyArray<Call> = [
          ['goals.get', { id: 'nobody-knows' }],
          ['plans.get', { id: 'nobody-knows' }],
          ['checks.get', { runId: 'nobody-knows' }],
          ['checkpoints.diff', { checkpointId: 'nobody-knows' }],
          ['checkpoints.rewind', { checkpointId: 'nobody-knows', confirm: true }],
        ]
        yield* refused(made, dave, unknown, false, 'member')
      }),
      withContent,
    ),
  )

  it.live('a run of another thread shows nothing beside a thread the caller reads', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* content
        const { secret, shared } = made.prepared
        for (const [operation, input] of [
          ['delegation.turnChildren', { threadId: shared.id, runId: secret.run }],
          ['delegation.pageTurnChildren', { threadId: shared.id, runIds: [secret.run] }],
        ] as const)
          assert.strictEqual(yield* made.said(bob, operation, input), '[]', operation)
      }),
      withContent,
    ),
  )

  it.live('a folder is read by the role in the project it lies in, and only by an admin outside of all', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* content
        const { secret, shared } = made.prepared
        const { project } = yield* made
          .read(root, 'threads.get', { thread: shared.id })
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ project: Schema.String }))))
        const log = (folder: string, thread?: string): Call => ['vcs.log', { root: folder, ...(thread === undefined ? {} : { thread }) }]
        yield* refused(made, bob, [log(project, shared.id)], false, 'viewer')
        yield* refused(made, bob, [log(project, secret.id), ...['/', '/nowhere', `${project}/../other`].map(folder => log(folder, shared.id))], true, 'viewer')
        yield* refused(made, guest, [log('/nowhere')], true, 'guest')
        yield* refused(made, root, [log('/nowhere')], false, 'owner')
      }),
      withContent,
    ),
  )

  it.live('what is followed of a thread is refused at the start, and ends when the right is taken', () =>
    boot(
      Effect.gen(function* () {
        const { kernel, prepared } = yield* content
        const following = (id: string): ReadonlyArray<Call> => [
          ['goals.watch', { threadId: id }],
          ['plans.watch', { threadId: id }],
          ['threads.subscriptionsWatch', { thread: id }],
          ['browser.view', { threadId: id, viewer: 'panel' }],
        ]
        /** How the stream ends, and a signal at its first element. */
        const follow = ([operation, input]: Call) =>
          Effect.gen(function* () {
            const started = yield* Deferred.make<void>()
            const ended = yield* kernel.streamEncoded(operation, input).pipe(
              Stream.runForEach(() => Deferred.succeed(started, undefined)),
              Effect.flip,
              Effect.map(({ _tag }) => _tag),
              withInvocation(dave),
              Effect.forkScoped,
            )

            return { started, ended }
          })
        for (const call of [...following(prepared.secret.id), ['fs.watch', { thread: prepared.secret.id }] as const])
          assert.strictEqual(yield* Effect.flatMap(follow(call), ({ ended }) => Fiber.join(ended)), 'OperationDenied', call[0])
        const lateCards = kernel
          .streamEncoded('ui.contextCardsLate', { threadId: prepared.secret.id, cards: ['example.card'] })
          .pipe(Stream.runCollect, withInvocation(dave))
        assert.strictEqual((yield* Effect.flip(lateCards))._tag, 'OperationDenied')
        yield* kernel.invoke(threadsShare, { thread: prepared.secret.id, with: 'dave', rights: ['read'] }).pipe(withInvocation(alice))
        assert.deepStrictEqual(yield* lateCards, [{ id: 'example.card', view: null }])
        const open = yield* Effect.forEach(following(prepared.secret.id), follow)
        for (const { started } of open) yield* Deferred.await(started)
        yield* kernel.invoke(threadsUnshare, { thread: prepared.secret.id, with: 'dave' }).pipe(withInvocation(alice))
        for (const { ended } of open) assert.strictEqual(yield* Fiber.join(ended), 'OperationDenied')
      }),
      withContent,
    ),
  )

  it.live('a live view of subscriptions names its thread, and says nothing of a thread the caller may not read', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* content
        const { kernel, prepared } = made
        const { secret, shared } = prepared
        // Left out, the thread would be the calling one, whose right is then never checked again.
        const unnamed = yield* kernel
          .streamEncoded('threads.subscriptionsWatch', {})
          .pipe(Stream.runHead, withInvocation(within(agentOf(dave), secret.id)), Effect.exit)
        assert.isTrue(Exit.isFailure(unnamed), 'a call without a thread is refused')

        const open = yield* kernel.invoke(threadsCreate, { title: 'Read by dave too' }).pipe(withInvocation(alice))
        yield* kernel.invoke(threadsShare, { thread: open.id, with: 'dave', rights: ['read'] }).pipe(withInvocation(alice))
        const heard = yield* Queue.unbounded<unknown>()
        yield* kernel.streamEncoded('threads.subscriptionsWatch', { thread: shared.id }).pipe(
          Stream.runForEach(event => Queue.offer(heard, event)),
          withInvocation(dave),
          Effect.forkScoped,
        )
        const next = Queue.take(heard).pipe(Effect.timeout('6 seconds'))
        yield* next
        yield* made.read(root, 'threads.subscribe', { threadId: shared.id, subscriberThreadId: secret.id })
        yield* made.read(root, 'threads.subscribe', { threadId: shared.id, subscriberThreadId: open.id })
        yield* next
        const more = yield* Queue.take(heard).pipe(Effect.timeoutOption('1 second'))
        assert.isTrue(Option.isNone(more), 'the pair with the private thread is not told')
      }),
      withContent,
    ),
  )

  it.live('a page hears of a source that is opened when it may read it', () => {
    const asked: globalThis.Array<Schema.Json> = []
    const requests = builtin({
      id: 'viewer-requests',
      description: 'Sends requests to the viewer.',
      enabledByDefault: true,
      config: Schema.Struct({}),
      plugins: () => [
        definePlugin({
          id: 'viewer-requests',
          version: '1.0.0',
          setup: Effect.succeed([
            contributeEach({
              select: ({ id }) => id === 'viewer.watch',
              build: () => ({ phase: 'around', name: 'viewer-requests', wrap: () => () => Stream.fromIterable(asked) }),
            }),
          ]),
        }),
      ],
    })

    return boot(
      Effect.gen(function* () {
        const { kernel, prepared } = yield* content
        asked.push(
          ...[prepared.secret.id, prepared.shared.id].map(thread => ({ _tag: 'Open', panel: null, location: { source: { _tag: 'ChangeSet', thread } } })),
          { _tag: 'Goto', panel: 'one', path: 'a.ts', side: 'head', line: 1, col: 1 },
        )
        const heard = (who: Invocation) =>
          kernel.streamEncoded('viewer.watch', { panel: null, location: null }).pipe(
            Stream.runCollect,
            Effect.map(all => JSON.stringify(all)),
            withInvocation(who),
          )
        for (const [name, who, secret, shared] of [
          ['owner', root, true, true],
          ['creator', alice, true, true],
          ['member', dave, false, true],
          ['viewer', bob, false, true],
          ['guest', guest, false, true],
          ['no organization', carol, false, false],
          ['server job', job, true, true],
        ] as const) {
          const all = yield* heard(who)
          assert.deepStrictEqual([all.includes(prepared.secret.id), all.includes(prepared.shared.id), all.includes('Goto')], [secret, shared, true], name)
        }
      }),
      { ...withContent, own: [requests] },
    )
  })

  it.live('what a background command was and said is shown to whoever may approve it', () =>
    boot(
      Effect.gen(function* () {
        const { kernel, prepared, said } = yield* content
        const { id } = prepared.shared
        yield* kernel
          .invoke(messagesSend, {
            thread: id,
            parts: [
              { _tag: 'ToolCall', callId: 'sweep', tool: 'Bash', input: { command: 'sweep --hall', description: 'Sweep the hall', run_in_background: true } },
              { _tag: 'ToolResult', callId: 'sweep', output: 'Command running in background with ID: b1', isError: false },
            ],
          })
          .pipe(withInvocation(agentOf(alice)))
        const jobs = (who: Invocation) => said(who, 'delegation.threadBackgroundJobs', { threadId: id })
        for (const [name, who] of [
          ['creator', alice],
          ['member', dave],
        ] as const) {
          const answer = yield* jobs(who)
          assert.isTrue(answer.includes('Sweep the hall') && answer.includes('sweep --hall'), name)
        }
        for (const [name, who] of [
          ['viewer', bob],
          ['guest', guest],
        ] as const)
          assert.notInclude(yield* jobs(who), 'hall', name)
        // What was kept while a person had the right is hidden once it is taken.
        yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'dave', role: 'viewer' }).pipe(withInvocation(root))
        const after = yield* jobs(dave)
        assert.include(after, '"callId":"sweep"')
        assert.notInclude(after, 'hall')
      }),
      withContent,
    ),
  )

  it.live('what a thread or a run waits for names a background job to whoever may approve it', () => {
    const jobs = definePlugin({
      id: 'fixture-jobs',
      version: '1.0.0',
      setup: Effect.succeed(
        runKind({
          kind: 'agent.external.fixture.background',
          description: 'A session’s background work.',
          input: Schema.Struct({ keeperId: Schema.String, tasks: Schema.Number, names: Schema.Array(Schema.String) }),
          output: WaitOutcome,
          run: ({ names }) =>
            awaitEvent('agent.background:fixture:1', {
              key: 'background',
              reason: { label: `${names[0]} and 1 more background job`, detail: null, hint: null, attempt: null, attempts: null, retryNow: null },
            }),
        }),
      ),
    })
    return boot(
      Effect.gen(function* () {
        const { kernel, read, said } = yield* scene
        const empty = (title: string) =>
          Effect.gen(function* () {
            const { id } = yield* kernel.invoke(threadsCreate, { title }).pipe(withInvocation(alice))
            yield* kernel.invoke(threadsShare, { thread: id, with: 'guest:inv_a:*', rights: ['read'] }).pipe(withInvocation(root))

            return id
          })
        const id = yield* empty('Working')
        yield* read(root, 'runs.start', {
          kind: 'agent.external.fixture.background',
          runId: 'jobs',
          threadId: id,
          input: { keeperId: 'one', tasks: 2, names: ['sweep --hall', 'dust --hall'] },
        })
        // A thread made from another is parked on the wake that starts it again: here, on a command.
        const watching = yield* empty('Watching')
        yield* kernel.invoke(threadsLink, { threadId: watching, parentId: id, kind: 'delegation' }).pipe(withInvocation(alice))
        yield* read(alice, 'wake.me', { threadId: watching, on: 'poll', target: 'test -f hall', once: true, message: 'The room is clean' })
        const heard = (who: Invocation) =>
          kernel.streamEncoded('runs.watch', { runId: 'jobs' }).pipe(
            Stream.takeUntil(event => JSON.stringify(event).includes('"state":"waiting"')),
            Stream.runCollect,
            Effect.map(all => JSON.stringify(all)),
            withInvocation(who),
          )
        const answers = (who: Invocation) =>
          Effect.gen(function* () {
            const asked: ReadonlyArray<Call> = [
              ['runs.get', { runId: 'jobs' }],
              ['runs.timeline', { runId: 'jobs' }],
              ['runs.list', { threadId: id }],
              ['runs.list', {}],
              ['threads.facts', { threads: [id] }],
              ['threads.facts', { threads: [watching] }],
              ['threads.placementFacts', { threads: [id] }],
              ['threads.placementFacts', { threads: [watching] }],
              ['threads.atWork', {}],
            ]
            const all = yield* Effect.forEach(asked, ([operation, input]) =>
              Effect.map(said(who, operation, input), answer => [`${operation} ${JSON.stringify(input)}`, answer] as const),
            )

            return [...all, ['runs.watch', yield* heard(who)] as const]
          })
        for (const [name, who, whole] of [
          ['owner', root, true],
          ['creator', alice, true],
          ['member', dave, true],
          ['viewer', bob, false],
          ['agent of a viewer', agentOf(bob), false],
          ['guest', guest, false],
        ] as const)
          for (const [asked, answer] of yield* answers(who)) {
            assert.isFalse(['OperationDenied', 'InvalidInput', 'ResolutionError', 'failed'].includes(answer) && whole, `${name}: ${asked} ${answer}`)
            assert.strictEqual(answer.includes('hall'), whole, `${name}: ${asked}`)
          }
        // A server job that acts for nobody reads what a thread waits for whole.
        assert.include(yield* said(job, 'threads.facts', { threads: [watching] }), 'test -f hall')
        // Everyone who reads the thread is still told how many there are.
        assert.include(yield* said(bob, 'threads.facts', { threads: [id] }), '"waitReason":"2 background jobs"')
      }),
      {
        ...withContent,
        own: [builtin({ id: 'fixture-jobs', description: 'Background work.', enabledByDefault: true, config: Schema.Struct({}), plugins: () => [jobs] })],
      },
    )
  })
})
