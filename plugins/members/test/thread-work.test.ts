import { assert, describe, it } from '@effect/vitest'
import { bestofGet } from '@notrecode/best-of/contracts'
import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { builtin } from '@notrecode/runtime'
import { threadsShare } from '@notrecode/members/contracts'
import { threadsArchive, threadsDelete } from '@notrecode/threads/contracts'
import { Array, Effect, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { agentOf, alice, bob, boot, type Calls, carol, dave, guest, job, root, sceneWith, type Threads } from './thread-scene.ts'

/**
 * Starting, stopping or moving work in a thread needs the right to do so there: its goals, plans, questions, files, tools,
 * repository, landings and mirrors, also when the call names one of those instead of the thread.
 */
const commit = '0'.repeat(40)
const forDave: Invocation = { ...job, participant: { ...job.participant, onBehalfOf: dave.participant } }
const within = (who: Invocation, thread: string): Invocation => ({ ...who, scope: { ...who.scope, thread } })
const decodeGoal = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))
const decodePlan = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String, runId: Schema.String }))
const decodeDraft = Schema.decodeUnknownEffect(Schema.Struct({ draft: Schema.Struct({ id: Schema.String }) }))
const decodeItem = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))
const decodeAsked = Schema.decodeUnknownEffect(Schema.NonEmptyArray(Schema.Struct({ id: Schema.String })))
const gate = { title: 'Ship it', steps: [{ key: 'gate', condition: { _tag: 'Approval', reason: 'requested-by-user' } }] }

type Call = readonly [operation: string, input: Schema.Json]

/** Every call that was answered otherwise than expected. An answer that is not the guard's is the operation's own: it was let through. */
const refused = (made: Calls, who: Invocation, all: ReadonlyArray<Call>, expected: boolean, name: string) =>
  Effect.gen(function* () {
    const answers = yield* Effect.forEach(all, ([operation, input]) => Effect.map(made.said(who, operation, input), answer => ({ operation, answer })))
    const wrong = answers.filter(({ answer }) => answer === 'InvalidInput' || answer === 'ResolutionError' || (answer === 'OperationDenied') !== expected)
    assert.deepStrictEqual(wrong, [], name)
  })
const strangers = [
  ['member', dave],
  ['viewer', bob],
  ['agent of a member', agentOf(dave)],
  ['job of a member', forDave],
  ['no organization', carol],
  ['guest', guest],
] as const
const readers = [
  ['viewer', bob],
  ['guest', guest],
] as const

/** A goal and a plan waiting for a yes on each thread, before anyone's rights count. */
const prepareWork = ({ read }: Calls, threads: Threads) => {
  const workOf = (thread: string) =>
    Effect.gen(function* () {
      const goal = yield* read(alice, 'goals.create', { threadId: thread, objective: 'Tidy the table', start: false }).pipe(Effect.flatMap(decodeGoal))
      const plan = yield* read(alice, 'plans.start', { threadId: thread, plan: gate }).pipe(Effect.flatMap(decodePlan))
      const asked = yield* read(alice, 'questions.list', { threadId: thread, status: 'all' }).pipe(Effect.flatMap(decodeAsked))

      const { draft } = yield* read(alice, 'drafts.create', { thread, title: 'Notes' }).pipe(Effect.flatMap(decodeDraft))
      const board = yield* read(alice, 'whiteboard.create', { thread, title: 'Sketch' }).pipe(Effect.flatMap(decodeItem))

      return { goal: goal.id, plan: plan.id, run: plan.runId, question: asked[0].id, draft: draft.id, board: board.id }
    })
  return Effect.all({ secret: workOf(threads.secret.id), shared: workOf(threads.shared.id) })
}
const work = sceneWith(prepareWork)
type Work = Effect.Success<typeof work>
interface On {
  readonly id: string
  readonly goal: string
  readonly plan: string
  readonly run: string
  readonly question: string
  readonly draft: string
  readonly board: string
}
const on = (made: Work, title: 'secret' | 'shared'): On => ({ id: made[title].id, ...made.prepared[title] })

/** Each call by the right it needs in the thread. The ones that end something come last. */
const steering = ({ id, goal, plan, run, question }: On): ReadonlyArray<Call> => [
  ['questions.ask', { threadId: id, wait: false, questions: [{ question: 'Which one?', options: [{ label: 'a' }, { label: 'b' }] }] }],
  ['questions.link', { id: question, kind: 'commit', value: commit }],
  ['questions.unlink', { id: question, kind: 'commit', value: commit }],
  ['questions.escalate', { id: question }],
  ['goals.update', { id: goal, objective: 'Tidy the whole table' }],
  ['goals.extend', { id: goal, rounds: 1, justification: 'more to sweep there' }],
  ['goals.pause', { id: goal }],
  ['goals.resume', { id: goal }],
  ['goals.block', { id: goal, reason: 'waiting for paint' }],
  ['goals.complete', { id: goal, evidence: 'the table is tidy' }],
  ['goals.create', { threadId: id, objective: 'Another one', start: false }],
  ['plans.extend', { id: plan, rounds: 1, justification: 'more to sweep there' }],
  ['plans.pause', { id: plan }],
  ['plans.resume', { id: plan }],
  ['projectScripts.run', { id: 'none', thread: id }],
  ['bestof.start', { threadId: id, task: 'Sweep', count: 2, project: '/nowhere' }],
  [
    'swarm.start',
    {
      threadId: id,
      version: 1,
      repository: '/nowhere',
      landing: 'swarm/one',
      base: commit,
      spec: 'Sweep',
      tasks: [{ key: 'one', prompt: 'Sweep', own: ['a.txt'] }],
    },
  ],
  ['delegation.resolve', { childThreadId: id, note: 'done' }],
  ['agent.timeLimit', { childThreadId: id, minutes: 60 }],
  ['threads.mute', { thread: id, target: id, muted: true }],
  ['agent.threadRoute', { threadId: id }],
  ['models.route.set', { target: { _tag: 'Thread', thread: id }, route: null }],
  ['context.compact', { threadId: id }],
  ['checkpoints.create', { threadId: id }],
  ['checks.run', { threadId: id }],
  ['runs.fork', { runId: run, through: 0 }],
  ['runs.skip', { runId: run, activity: 'none', value: null }],
  ['runs.compensate', { runId: run, confirm: true }],
  ['references.attach', { name: 'none', threadId: id }],
  ['references.detach', { name: 'none', threadId: id }],
  ['vcs.describe', { thread: id, revision: '@', message: 'chore: words' }],
  ['vcs.new', { thread: id, revision: '@' }],
  ['vcs.edit', { thread: id, revision: '@' }],
  ['vcs.duplicate', { thread: id, revision: '@' }],
  ['vcs.revert', { thread: id, revision: '@' }],
  ['vcs.rebase', { thread: id, revision: '@', onto: '@' }],
  ['vcs.bookmark.set', { thread: id, name: 'one', revision: '@' }],
  ['vcs.tag.set', { thread: id, name: 'one', revision: '@' }],
  ['vcs.fetch', { thread: id }],
  ['vcs.undo', { thread: id }],
  ['vcs.abandon', { thread: id, revision: '@', confirm: true }],
  ['plans.cancel', { id: plan }],
]
const approving = ({ id, plan, run }: On): ReadonlyArray<Call> => [
  ['envelopes.create', { threadId: id, scope: { operations: ['fs.write'] } }],
  ['plans.reject', { id: plan, reason: 'not yet' }],
  ['plans.approve', { id: plan }],
  ['swarm.land', { runId: run, confirm: true }],
  ['vcs.push', { thread: id, confirm: true }],
  ['thread.pullRequest.open', { thread: id, title: 'One', base: 'main', confirm: true }],
]
const drawing = (boardId: string): ReadonlyArray<Call> => [
  ['whiteboard.update', { boardId, expectedRevision: 1, title: 'Plan' }],
  ['whiteboard.draw', { boardId, shapes: [{ kind: 'text', text: 'words' }] }],
  ['whiteboard.restore', { boardId }],
  ['whiteboard.open', { boardId }],
]
const looking = (boardId: string): ReadonlyArray<Call> => [
  ['whiteboard.read', { boardId }],
  ['whiteboard.export', { boardId, format: 'svg' }],
]
const posting = ({ id, draft, board }: On): ReadonlyArray<Call> => [
  ['artifacts.put', { thread: id, text: 'words', name: 'words.txt' }],
  ['artifacts.copyNamed', { thread: id, seq: 1, named: 'none.png' }],
  ['artifacts.deliver', { thread: id, files: [{ text: 'words', name: 'words.txt' }] }],
  ['whiteboard.create', { thread: id, title: 'Board' }],
  ...drawing(board),
  ['drafts.create', { thread: id, title: 'Draft' }],
  ['drafts.append', { draftId: draft, text: 'words' }],
  ['sharedPanels.set', { thread: id, kind: 'page', id: 'none', changes: [{ key: 'one', value: true }], write: { client: 'phone', count: 1 } }],
  ['sharedPanels.change', { thread: id, kind: 'page', id: 'none', changes: [{ key: 'agent/one', value: true, revision: 0 }] }],
  [
    'artifacts.pageErrors.report',
    { thread: id, artifact: 'sha256:0000000000000000000000000000000000000000000000000000000000000000', kind: 'error', text: 'x is not defined' },
  ],
  ['artifacts.pageErrors.tell', { thread: id, artifact: 'sha256:0000000000000000000000000000000000000000000000000000000000000000' }],
  ['notreui.card.open', { threadId: id, cardKey: 'id:one' }],
  ['threads.side.promote', { thread: id, messageIds: ['none'] }],
]
const reading = ({ id, board }: On): ReadonlyArray<Call> => [
  ...looking(board),
  ['notreui.saved.save', { threadId: id, source: 'root = Card("One", [])' }],
  ['viewer.open', { thread: id, sourceText: 'words' }],
  ['artifacts.pageErrors.get', { thread: id, artifact: 'sha256:0000000000000000000000000000000000000000000000000000000000000000' }],
  ['threads.side.open', { thread: id }],
  ['threads.side.ask', { thread: id, text: 'Which table?' }],
]
const managing = (made: Work, { id, run, board }: On): ReadonlyArray<Call> => [
  ['whiteboard.remove', { boardId: board, confirm: true }],
  ['threads.setProject', { thread: id, project: `/nowhere/${made.shared.id}` }],
  ['runs.prune', { runIds: [run], confirm: true }],
  ['threads.delete', { threads: [id] }],
]
/** What the `edit` right opens: the thread's boards and shared panels, and the card that reads them. */
const editing = ({ id, board }: On): ReadonlyArray<Call> => [
  ...drawing(board),
  ['sharedPanels.set', { thread: id, kind: 'page', id: 'none', changes: [{ key: 'one', value: true }], write: { client: 'phone', count: 1 } }],
  ['sharedPanels.change', { thread: id, kind: 'page', id: 'none', changes: [{ key: 'agent/one', value: true, revision: 0 }] }],
  ['notreui.card.open', { threadId: id, cardKey: 'id:one' }],
]
const changing = (made: Work, of: On) => [...steering(of), ...approving(of), ...posting(of), ...managing(made, of)]
const withWork = {
  also: [
    'goals',
    'plans',
    'project-scripts',
    'best-of',
    'swarm',
    'artifacts',
    'whiteboard',
    'drafts',
    'delegation',
    'project-checks',
    'checkpoints',
    'references',
    'side-chat',
    'notreui',
    'shared-panels',
    'code-viewer',
    'thread-notify',
  ],
  inProject: true,
}

/** What the server does in a thread on its own: its landings, sweeps, checks and deliveries. */
const byJobs = new Set([
  'questions.ask',
  'goals.create',
  'artifacts.put',
  'drafts.create',
  'whiteboard.draw',
  'whiteboard.remove',
  'checks.run',
  'context.compact',
  'vcs.abandon',
  'vcs.bookmark.set',
  'vcs.rebase',
  'runs.prune',
  'threads.delete',
])

// The first case pays the cold start of the runtime, which took over 10 s on a busy worker (2026-12-26).
describe('work in a thread needs the right to do it there', { timeout: 30_000 }, () => {
  // One person each: every call is asked for real, some sixty of them.
  for (const [name, who] of strangers)
    it.live(`whoever cannot read the thread starts, stops and moves nothing in it: ${name}`, () =>
      boot(
        Effect.gen(function* () {
          const made = yield* work
          const secret = on(made, 'secret')
          yield* refused(made, who, [...changing(made, secret), ...reading(secret)], true, name)
        }),
        withWork,
      ),
    )

  it.live('whoever only reads it changes nothing in it', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* work
        const shared = on(made, 'shared')
        // An old card that holds values, as one from before shared panels: an open by somebody with the right copies them.
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO notreui_cards (thread_id, card_key, card, locked, answered, revision, updated_at)
            VALUES (${shared.id}, 'id:one', ${JSON.stringify({ vars: { n: 2 }, initials: { n: 1 } })}, 1, ${JSON.stringify(['Book'])}, 3, 0)`
        yield* sql`INSERT INTO notreui_shared (thread_id, shared, updated_at) VALUES (${shared.id}, ${JSON.stringify({ vars: { team: 'blue' }, initials: {} })}, 0)`
        // A refused open copies nothing into the board's or the card's shared panels: the thread's panels stay as they were.
        const panels = Effect.all(
          ['whiteboard', 'notreui-card', 'notreui-thread'].map(kind => made.read(alice, 'sharedPanels.get', { thread: shared.id, kind })),
        )
        const before = yield* panels
        for (const [name, who] of readers) yield* refused(made, who, changing(made, shared), true, name)
        assert.deepStrictEqual(yield* panels, before)
        // The old card was really there to copy: its owner's open does.
        yield* made.read(alice, 'notreui.card.open', { threadId: shared.id, cardKey: 'id:one' })
        assert.include(JSON.stringify(yield* made.read(alice, 'sharedPanels.get', { thread: shared.id, kind: 'notreui-card' })), '"var/n":2')
        assert.include(JSON.stringify(yield* made.read(alice, 'sharedPanels.get', { thread: shared.id, kind: 'notreui-thread' })), '"var/team":"blue"')
      }),
      withWork,
    ),
  )

  it.live('whoever holds read and edit changes its boards and shared panels, and sends, steers or approves nothing', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* work
        const shared = on(made, 'shared')
        yield* made.kernel.invoke(threadsShare, { thread: shared.id, with: 'carol', rights: ['read', 'edit'] }).pipe(withInvocation(root))
        const opened = new Set(editing(shared).map(([operation]) => operation))
        // The side chat asks a model, which is posting: it stays with queue, as every call below.
        const sideChat = (call: Call) => call[0].startsWith('threads.side.')
        yield* refused(made, carol, [...reading(shared).filter(call => !sideChat(call)), ...editing(shared)], false, 'an editor')
        yield* refused(
          made,
          carol,
          [
            ['messages.send', { thread: shared.id, parts: [{ _tag: 'Text', text: 'ship it' }] }],
            ...reading(shared).filter(sideChat),
            ...[...posting(shared), ...steering(shared), ...approving(shared), ...managing(made, shared)].filter(([operation]) => !opened.has(operation)),
          ],
          true,
          'an editor',
        )
      }),
      withWork,
    ),
  )

  it.live('a member who may steer and approve it does', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* work
        const shared = on(made, 'shared')
        yield* refused(made, dave, [...reading(shared), ...posting(shared), ...steering(shared), ...approving(shared)], false, 'member')
      }),
      withWork,
    ),
  )

  it.live('its creator is not held back, and neither is a server job that acts for nobody', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* work
        const secret = on(made, 'secret')
        yield* refused(made, alice, [...reading(secret), ...posting(secret), ...steering(secret), ...approving(secret)], false, 'creator')
        const calls = [...steering(secret), ...posting(secret), ...managing(made, secret)]
        yield* refused(
          made,
          job,
          calls.filter(([operation]) => byJobs.has(operation)),
          false,
          'job',
        )
      }),
      withWork,
    ),
  )

  it.live('a call that leaves its thread out is decided on the calling one, and one without any by the project', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* work
        const { secret, shared } = made
        const own: ReadonlyArray<Call> = [
          ['threads.mute', { target: shared.id, muted: true }],
          ['artifacts.put', { text: 'words', name: 'words.txt' }],
          ['whiteboard.create', { title: 'Board' }],
          ['goals.pause', {}],
          ['vcs.fetch', {}],
        ]
        yield* refused(made, within(agentOf(dave), shared.id), own, false, 'agent of a member')
        yield* refused(made, within(agentOf(bob), shared.id), own, true, 'agent of a viewer')
        yield* refused(made, within(agentOf(alice), secret.id), own, false, 'agent of the creator')
        // Its own thread opens no other one.
        yield* refused(made, within(agentOf(dave), shared.id), steering(on(made, 'secret')), true, 'agent of a member')
        // Nobody's thread: a file kept for its reader alone passes, work that names no thread is an admin's.
        yield* refused(made, bob, [['artifacts.put', { text: 'words', name: 'words.txt' }]], false, 'viewer')
        yield* refused(
          made,
          dave,
          [
            ['goals.pause', {}],
            ['vcs.fetch', {}],
          ],
          true,
          'member',
        )
        // An id nobody holds is the operation's to answer.
        yield* refused(
          made,
          dave,
          [
            ['goals.pause', { id: 'nobody-knows' }],
            ['plans.pause', { id: 'nobody-knows' }],
            ['questions.escalate', { id: 'nobody-knows' }],
          ],
          false,
          'member',
        )
      }),
      withWork,
    ),
  )

  it.live('a run nobody knows and one the caller cannot read get the same answer, which names the list to look in', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* work
        const { run } = on(made, 'secret')
        const denied = Schema.decodeUnknownEffect(Schema.Struct({ _tag: Schema.Literal('OperationDenied'), reason: Schema.String }))
        const answer = (who: Invocation, operation: string, input: { readonly runId: string } & Record<string, Schema.Json>) =>
          made.read(who, operation, input).pipe(
            Effect.flip,
            Effect.flatMap(denied),
            Effect.map(({ reason }) => reason.replaceAll(input.runId, 'RUN')),
          )
        for (const [name, who] of strangers)
          for (const [operation, rest] of [
            ['runs.fork', { through: 0 }],
            ['runs.skip', { activity: 'none', value: null }],
            ['runs.compensate', { confirm: true }],
          ] as const) {
            const hidden = yield* answer(who, operation, { runId: run, ...rest })
            const unknown = yield* answer(who, operation, { runId: 'nobody-knows', ...rest })
            assert.strictEqual(hidden, unknown, `${name} ${operation}`)
            assert.include(hidden, 'notre runs list', name)
          }
      }),
      withWork,
    ),
  )

  it.live('starting one or several items of the board needs a role that may do work in the project', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* work
        const { id } = yield* made.read(alice, 'backlog.create', { title: 'Sweep' }).pipe(Effect.flatMap(decodeItem))
        const start: ReadonlyArray<Call> = [
          ['backlog.start', { id }],
          ['backlog.startSelection', { ids: [id] }],
        ]
        for (const [name, who] of [
          ['viewer', bob],
          ['no organization', carol],
          ['guest', guest],
        ] as const)
          yield* refused(made, who, start, true, name)
        yield* refused(made, dave, start, false, 'member')
      }),
      { ...withWork, also: [...withWork.also, 'backlog'] },
    ),
  )

  it.live('a whiteboard of no thread is decided by the role in its project', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* work
        const boardOf = (place: { readonly project?: string }) =>
          Effect.map(Effect.flatMap(made.read(root, 'whiteboard.create', { title: 'Everyone', ...place }), decodeItem), ({ id }) => id)
        const boards = [yield* boardOf({ project: '/nowhere' }), yield* boardOf({})]
        for (const board of boards) {
          const removing: ReadonlyArray<Call> = [['whiteboard.remove', { boardId: board, confirm: true }]]
          yield* refused(made, dave, [...looking(board), ...drawing(board)], false, 'member')
          yield* refused(made, bob, looking(board), false, 'viewer')
          yield* refused(made, bob, [...drawing(board), ...removing], true, 'viewer')
          for (const [name, who] of [
            ['no organization', carol],
            ['guest', guest],
          ] as const)
            yield* refused(made, who, [...looking(board), ...drawing(board), ...removing], true, name)
        }
        // Its reader sees it, and a board nobody made is the operation's to answer.
        yield* refused(made, bob, looking(on(made, 'shared').board), false, 'viewer')
        yield* refused(made, dave, looking('00000000-0000-4000-8000-000000000000'), false, 'member')
      }),
      withWork,
    ),
  )

  it.live('a folder is decided by the thread whose workspace or project it is, whatever thread the call names', () => {
    const workspaces: globalThis.Array<Schema.Json> = []
    // A workspace of the secret thread as the list shows it, without a repository to branch.
    const listed = builtin({
      id: 'listed-workspaces',
      description: 'Lists a workspace.',
      enabledByDefault: true,
      config: Schema.Struct({}),
      plugins: () => [
        definePlugin({
          id: 'listed-workspaces',
          version: '1.0.0',
          setup: Effect.succeed([
            contributeEach({
              select: ({ id }) => id === 'workspaces.list',
              build: () => ({
                phase: 'around',
                name: 'listed-workspaces',
                wrap: next => given => {
                  const rows = next(given)
                  return Stream.isStream(rows) ? rows : Effect.map(rows, listed => [...Array.ensure(listed), ...workspaces])
                },
              }),
            }),
          ]),
        }),
      ],
    })
    return boot(
      Effect.gen(function* () {
        const made = yield* work
        const { read, secret, shared } = made
        const path = '/scratch/Workspaces/secret'
        workspaces.push({ thread: secret.id, project: '/scratch', name: 'secret', path, base: commit, vcs: 'git', createdAt: 0, repos: [] })
        const { project } = yield* read(root, 'threads.get', { thread: shared.id }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ project: Schema.String }))),
        )
        const fetching = (root: string): Call => ['vcs.fetch', { root, thread: shared.id }]
        yield* refused(made, dave, [fetching(project), fetching(`${project}/inside`)], false, 'its project')
        yield* refused(
          made,
          dave,
          [path, `${path}/inside`, path.toUpperCase(), `${project}/../other`, '/', '/nowhere', 'relative'].map(fetching),
          true,
          'another folder',
        )
        yield* refused(made, dave, [['vcs.fetch', { root: project }]], true, 'no thread named')
        yield* refused(made, alice, [['vcs.fetch', { root: path }]], false, 'creator')
        yield* refused(made, root, ['/nowhere'].map(fetching), false, 'owner')
      }),
      { ...withWork, own: [listed] },
    )
  })

  it.live('a batch of attempts is cleared by whoever manages the thread it was started from', () => {
    const batches = new Map<string, Schema.Json>()
    const startedFrom = (id: string, threadId: string) =>
      batches.set(id, { id, threadId, project: '/scratch', task: 'Sweep', base: null, createdAt: 0, cancelledAt: null, candidates: [] })
    const known = builtin({
      id: 'known-batches',
      description: 'Knows two batches.',
      enabledByDefault: true,
      config: Schema.Struct({}),
      plugins: () => [
        definePlugin({
          id: 'known-batches',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(bestofGet).around({
              name: 'known-batches',
              wrap: next => input => {
                const batch = batches.get(input.batch)
                return batch === undefined ? next(input) : Schema.decodeUnknownEffect(bestofGet.output)(batch).pipe(Effect.orDie)
              },
            }),
          ]),
        }),
      ],
    })
    const clearing = (batch: string): ReadonlyArray<Call> => [['bestof.discard', { batch, confirm: true }]]
    return boot(
      Effect.gen(function* () {
        const made = yield* work
        startedFrom('of-secret', made.secret.id)
        startedFrom('of-shared', made.shared.id)
        for (const [name, who] of strangers) yield* refused(made, who, clearing('of-secret'), true, name)
        for (const [name, who] of readers) yield* refused(made, who, clearing('of-shared'), true, name)
        yield* refused(made, dave, clearing('of-shared'), false, 'member')
        yield* refused(made, alice, clearing('of-secret'), false, 'creator')
        yield* refused(made, job, clearing('of-secret'), false, 'job')
        yield* refused(made, dave, clearing('nobody-knows'), false, 'member')
      }),
      { ...withWork, own: [known] },
    )
  })

  it.live('what is left of a deleted thread, or holds for more than one, is the owner’s to change', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* work
        const { kernel, secret } = made
        const whole: ReadonlyArray<Call> = [
          ['runs.prune', { olderThanDays: 400, confirm: true }],
          ['models.route.set', { target: { _tag: 'Installation' }, route: null }],
          ['threads.delete', { threads: [made.shared.id, secret.id] }],
        ]
        for (const [name, who] of strangers) yield* refused(made, who, whole, true, name)
        yield* refused(made, root, whole, false, 'owner')
        const gone = on(made, 'shared')
        yield* kernel.invoke(threadsArchive, { thread: gone.id }).pipe(withInvocation(root))
        yield* kernel.invoke(threadsDelete, { threads: [gone.id], confirm: true }).pipe(withInvocation(root))
        const named = [...steering(gone), ...approving(gone), ...posting(gone)].filter(([, input]) => JSON.stringify(input).includes(gone.id))
        for (const [name, who] of strangers) yield* refused(made, who, named, true, name)
      }),
      withWork,
    ),
  )
})
