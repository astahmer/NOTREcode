import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { threadsShare, threadsUnshare } from '@notrecode/members/contracts'
import { threadsArchive, threadsDelete } from '@notrecode/threads/contracts'
import { Effect, Schema, Stream } from 'effect'
import { open } from './harness.ts'
import { agentOf, alice, bob, boot, calls, carol, dave, decodeId, decodeRun, everyone, guest, job, reviewsOf, root, scene, sceneWith } from './thread-scene.ts'

/**
 * What a read says in a thread's own words (its turns, the questions asked there, the triggers that wake it) follows the
 * right to read that thread.
 */
const Board = Schema.Struct({ counts: Schema.Struct({ total: Schema.Number }) })
const decodeCounted = Schema.decodeUnknownEffect(Schema.Struct({ count: Schema.Number }))

/** The reads that take a thread and say what it planned, works on and changed. */
const namingThread = (id: string): ReadonlyArray<readonly [string, Schema.Json]> => [
  ['todos.get', { threadId: id }],
  ['workstream.thread', { threadId: id }],
  ['reviews.waiting', { threadId: id }],
  ['reviews.changes', { threadId: id, runId: 'none' }],
  ['reviews.threadDiff', { threadId: id }],
  ['workspaces.diff', { thread: id }],
  ['workspaces.paths', { thread: id }],
  ['workspaces.status', { thread: id }],
]

describe('the words of a thread follow the right to read it', () => {
  it.live('turns, questions and triggers', () =>
    boot(
      Effect.gen(function* () {
        const { said, secret, shared } = yield* scene
        for (const { name, reads, who } of everyone)
          for (const [title, thread] of [
            ['Secret', secret],
            ['Shared', shared],
          ] as const) {
            const may = reads.includes(title)
            const shows = (what: string, answer: string, words: string) => {
              assert.strictEqual(answer.includes(`${title} ${words}`), may, `${name}: ${what} of ${title}`)
              if (!may) assert.notInclude(answer, thread.id, `${name}: ${what} names ${title}`)
            }
            shows('threads.turns', yield* said(who, 'threads.turns', { thread: thread.id }), 'words')
            shows('questions.board', yield* said(who, 'questions.board', { threadId: thread.id }), 'question?')
            shows('triggers.list', yield* said(who, 'triggers.list'), 'wake')
            shows('triggers.list of the thread', yield* said(who, 'triggers.list', { threadId: thread.id }), 'wake')
            shows('triggers.get', yield* said(who, 'triggers.get', { id: thread.trigger }), 'wake')
            shows('triggers.history', yield* said(who, 'triggers.history'), 'fire')
          }
      }),
    ),
  )

  it.live('what a thread plans, works on and changed', () =>
    boot(
      Effect.gen(function* () {
        const { said, secret, shared } = yield* scene
        const forDave = { ...job, participant: { ...job.participant, onBehalfOf: dave.participant } }
        const readers = [
          ...everyone.map(({ reads, ...each }) => ({ ...each, reads: [...reads] })),
          { name: 'job', who: job, reads: ['Secret', 'Shared'] },
          { name: 'job of a member', who: forDave, reads: ['Shared'] },
        ]
        for (const { name, reads, who } of readers)
          for (const [title, { id }] of [
            ['Secret', secret],
            ['Shared', shared],
          ] as const)
            for (const [operation, input] of namingThread(id))
              assert.strictEqual((yield* said(who, operation, input)) !== 'OperationDenied', reads.includes(title), `${name}: ${operation} of ${title}`)
      }),
    ),
  )

  it.live('a review shows its changes to who reads its thread, and is no row for anyone else', () =>
    boot(
      Effect.gen(function* () {
        const { prepared: reviews, said } = yield* sceneWith(reviewsOf)
        for (const { name, reads, who } of [...everyone, { name: 'job', who: job, reads: ['Secret', 'Shared'] }])
          for (const title of ['Secret', 'Shared'] as const) {
            const may = reads.includes(title)
            assert.strictEqual((yield* said(who, 'reviews.list')).includes(reviews[title]), may, `${name}: reviews.list of ${title}`)
            const review = yield* said(who, 'reviews.get', { reviewId: reviews[title] })
            assert.strictEqual(review.includes(`${title} summary`), may, `${name}: reviews.get of ${title}`)
            assert.strictEqual(review.includes(`${title}-plan.txt`), may, `${name}: files of ${title}`)
          }
        assert.strictEqual(yield* said(dave, 'reviews.get', { reviewId: 'none' }), 'OperationFailed', 'the operation itself says there is none')
      }),
    ),
  )

  it.live('a number counts no more than the rows', () =>
    boot(
      Effect.gen(function* () {
        const { read, secret } = yield* scene
        const total = (who: Invocation) =>
          read(who, 'questions.board', { threadId: secret.id }).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Board)),
            Effect.map(({ counts }) => counts.total),
          )
        assert.deepStrictEqual([yield* total(alice), yield* total(dave)], [1, 0])
      }),
    ),
  )

  it.live('a trigger is read by who reads every thread it names; one that names none, by everyone but a guest', () =>
    boot(
      Effect.gen(function* () {
        const { read, said, secret, shared } = yield* scene
        const { id: between } = yield* read(root, 'triggers.create', {
          name: 'Between',
          source: { type: 'thread', config: { threadId: secret.id } },
          action: { _tag: 'Wake', threadId: shared.id, message: 'Between words' },
        }).pipe(Effect.flatMap(decodeId))
        const { id: nightly } = yield* read(root, 'triggers.create', {
          name: 'Nightly',
          source: { type: 'timer', config: { every: '1d' } },
          action: { _tag: 'Invoke', operation: 'threads.list', input: {} },
        }).pipe(Effect.flatMap(decodeId))
        const shown = (who: Invocation) => Effect.map(said(who, 'triggers.list'), answer => [answer.includes(between), answer.includes(nightly)])
        assert.deepStrictEqual(yield* shown(alice), [true, true])
        assert.deepStrictEqual(yield* shown(dave), [false, true])
        assert.deepStrictEqual(yield* shown(guest), [false, false])
        assert.strictEqual(yield* said(dave, 'triggers.get', { id: between }), 'OperationDenied')
        assert.strictEqual(yield* said(dave, 'triggers.get', { id: 'trg_none' }), 'OperationFailed', 'the operation itself says there is none')
      }),
    ),
  )

  it.live('a trigger that names a run is read by who reads the run’s thread', () =>
    boot(
      Effect.gen(function* () {
        const { read, prepared, said } = yield* sceneWith(({ read: ask }, { secret, shared }) =>
          Effect.gen(function* () {
            const runOf = (threadId: string) =>
              ask(alice, 'agent.run', { threadId, agent: 'default', wait: true }).pipe(
                Effect.flatMap(decodeRun),
                Effect.map(({ runId }) => runId),
              )
            return { secret: yield* runOf(secret.id), shared: yield* runOf(shared.id) }
          }),
        )
        const timer = { type: 'timer', config: { every: '1d' } }
        const listed = { _tag: 'Invoke', operation: 'threads.list', input: {} }
        const shapes: ReadonlyArray<readonly [string, (run: string) => { readonly source: Schema.Json; readonly action: Schema.Json }]> = [
          ['source', run => ({ source: { type: 'run', config: { runIds: [run] } }, action: listed })],
          ['signal', run => ({ source: timer, action: { _tag: 'Signal', event: 'go', runId: run } })],
          ['invoke', run => ({ source: timer, action: { _tag: 'Invoke', operation: 'runs.get', input: { runId: run } } })],
          ['start', run => ({ source: timer, action: { _tag: 'StartRun', kind: 'agent.turn', input: { runId: run } } })],
          ['steps', run => ({ source: timer, action: { _tag: 'Steps', steps: [listed, { _tag: 'Signal', event: 'go', runId: run }] } })],
          ['address', run => ({ source: timer, action: { _tag: 'Invoke', operation: 'runs.get', input: { about: `run:${run}` } } })],
        ]
        for (const [shape, of] of shapes)
          for (const [title, run] of [
            ['Secret', prepared.secret],
            ['Shared', prepared.shared],
            ['unknown', 'run_nobody_knows'],
          ] as const) {
            const { id } = yield* read(root, 'triggers.create', { name: `${shape} ${title}`, enabled: false, ...of(run) }).pipe(Effect.flatMap(decodeId))
            for (const { name, reads, who } of everyone)
              assert.strictEqual(
                (yield* said(who, 'triggers.list')).includes(id),
                who === root || reads.includes(title),
                `${name}: ${shape} of the ${title} run`,
              )
          }
      }),
    ),
  )

  it.live('a run that is filled in when a trigger fires leaves it to who reads the thread it names', () =>
    boot(
      Effect.gen(function* () {
        const { read, said, secret, shared } = yield* scene
        const filled = { _tag: 'Invoke', operation: 'runs.get', input: { runId: '{{event.data.runId}}' } }
        const made = (name: string, source: Schema.Json) =>
          read(root, 'triggers.create', { name, enabled: false, source, action: filled }).pipe(
            Effect.flatMap(decodeId),
            Effect.map(({ id }) => id),
          )
        const ofShared = yield* made('Shared turns', { type: 'run', config: { threadId: shared.id } })
        const ofSecret = yield* made('Secret turns', { type: 'run', config: { threadId: secret.id } })
        const ofAny = yield* made('Any turn', { type: 'run', config: { kind: 'agent.turn' } })
        const shown = (who: Invocation) => Effect.map(said(who, 'triggers.list'), answer => [ofShared, ofSecret, ofAny].map(id => answer.includes(id)))
        assert.deepStrictEqual(yield* shown(root), [true, true, true])
        assert.deepStrictEqual(yield* shown(alice), [true, true, false])
        assert.deepStrictEqual(yield* shown(dave), [true, false, false])
      }),
    ),
  )

  it.live('what is kept of a deleted thread is the owner’s to read', () =>
    boot(
      Effect.gen(function* () {
        const { kernel, said, secret } = yield* sceneWith(({ read }, threads) =>
          read(alice, 'todos.write', { threadId: threads.secret.id, todos: [{ content: 'Secret step', status: 'pending' }] }),
        )
        const todos = (who: Invocation) => said(who, 'todos.get', { threadId: secret.id })
        yield* kernel.invoke(threadsArchive, { thread: secret.id }).pipe(withInvocation(root))
        assert.include(yield* todos(alice), 'Secret step')
        assert.strictEqual(yield* todos(dave), 'OperationDenied', 'archived')
        yield* kernel.invoke(threadsDelete, { threads: [secret.id], confirm: true }).pipe(withInvocation(root))
        for (const [operation, input] of [['threads.turns', { thread: secret.id }], ...namingThread(secret.id)] as const)
          for (const who of [alice, dave, bob, agentOf(dave), carol, guest])
            assert.strictEqual(yield* said(who, operation, input), 'OperationDenied', `${who.participant.id}: ${operation}`)
        for (const who of [root, job]) assert.include(yield* todos(who), 'Secret step')
      }),
    ),
  )

  it.live('a server job that acts for nobody reads every trigger and question; one that acts for a person, that person’s', () =>
    boot(
      Effect.gen(function* () {
        const { said, secret } = yield* scene
        const forDave = { ...job, participant: { ...job.participant, onBehalfOf: dave.participant } }
        for (const [who, may] of [
          [job, true],
          [forDave, false],
        ] as const) {
          assert.strictEqual((yield* said(who, 'triggers.list')).includes('Secret wake'), may)
          assert.strictEqual((yield* said(who, 'triggers.history')).includes('Secret fire'), may)
          assert.strictEqual((yield* said(who, 'questions.board', { threadId: secret.id })).includes('Secret question?'), may)
        }
      }),
    ),
  )

  it.live('the live number of triggers starts with the caller’s and follows each change of one or of a right', () =>
    boot(
      Effect.gen(function* () {
        const { kernel, read, secret, shared } = yield* scene
        const watched = yield* open(kernel.streamEncoded('triggers.watch', { enabled: true }).pipe(Stream.mapEffect(answer => decodeCounted(answer))), dave)
        assert.deepStrictEqual(yield* watched.take, { count: 1 })
        // Nothing is said of a trigger dave does not read: the next word is about the one he does.
        yield* read(root, 'triggers.disable', { id: secret.trigger })
        yield* read(root, 'triggers.enable', { id: secret.trigger })
        yield* read(root, 'triggers.disable', { id: shared.trigger })
        assert.deepStrictEqual(yield* watched.take, { count: 0 })
        yield* kernel.invoke(threadsShare, { thread: secret.id, with: 'dave', rights: ['read'] }).pipe(withInvocation(alice))
        assert.deepStrictEqual(yield* watched.take, { count: 1 })
        yield* kernel.invoke(threadsUnshare, { thread: secret.id, with: 'dave' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(yield* watched.take, { count: 0 })
      }),
    ),
  )

  it.live('without an organization everyone reads every trigger, question and turn, as before', () =>
    boot(
      Effect.gen(function* () {
        const { said, threadOf } = yield* calls
        const thread = yield* threadOf(alice, 'Open')
        for (const who of [root, dave]) {
          assert.include(yield* said(who, 'triggers.list'), 'Open wake')
          assert.include(yield* said(who, 'triggers.history'), 'Open fire')
          assert.include(yield* said(who, 'triggers.get', { id: thread.trigger }), 'Open wake')
          assert.include(yield* said(who, 'questions.board', { threadId: thread.id }), 'Open question?')
          assert.include(yield* said(who, 'threads.turns', { thread: thread.id }), 'Open words')
        }
      }),
    ),
  )
})

describe('the skills of a thread’s project', () => {
  it.live('skill queries require read access only when a thread is named', () =>
    boot(
      Effect.gen(function* () {
        const { said, secret, shared } = yield* scene
        for (const [operation, input] of [
          ['skills.list', {}],
          ['skills.get', { name: 'megacook' }],
        ] as const) {
          assert.include(yield* said(dave, operation, input), 'megacook', operation)
          assert.include(yield* said(dave, operation, { ...input, thread: shared.id }), 'megacook', operation)
          assert.strictEqual(yield* said(dave, operation, { ...input, thread: secret.id }), 'OperationDenied', operation)
        }
      }),
      { also: ['skills'] },
    ),
  )
})
