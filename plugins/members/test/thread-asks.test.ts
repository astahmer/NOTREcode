import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { threadsArchive, threadsDelete } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { agentOf, alice, boot, carol, dave, everyone, guest, job, root, sceneWith } from './thread-scene.ts'

/** An ask is a person's message: what it says follows the right to read the thread it comes from. */
const decodeCaptured = Schema.decodeUnknownEffect(Schema.Struct({ proposed: Schema.NonEmptyArray(Schema.Struct({ id: Schema.String })) }))
const Row = Schema.Struct({ id: Schema.String, stage: Schema.String })
const decodeBoard = Schema.decodeUnknownEffect(
  Schema.Struct({
    rows: Schema.Array(Row),
    groups: Schema.Array(Schema.Struct({ rows: Schema.Array(Row) })),
    threads: Schema.Array(Schema.Struct({ id: Schema.String })),
    counts: Schema.Struct({ queued: Schema.Number, inProgress: Schema.Number, built: Schema.Number, landed: Schema.Number, closed: Schema.Number }),
  }),
)
const Linked = Schema.Array(Schema.Struct({ id: Schema.String }))
const decodeLinked = Schema.decodeUnknownEffect(
  Schema.Struct({
    rows: Schema.Array(Schema.Struct({ id: Schema.String, threads: Linked, waitingQuestions: Schema.Array(Schema.Struct({ question: Schema.String })) })),
    threads: Linked,
  }),
)
const decodeQuestions = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String, question: Schema.String })))
const decodeHistory = Schema.decodeUnknownEffect(Schema.Struct({ entries: Schema.Array(Schema.Unknown), total: Schema.Number, more: Schema.Number }))
const decodeInfo = Schema.decodeUnknownEffect(Schema.Struct({ project: Schema.String }))
const decodePlace = Schema.decodeUnknownEffect(Schema.Struct({ path: Schema.String }))
const words = { Secret: 'Please paint the secret door green', Shared: 'Please move the shared table outside' }

/** A plan of the project, and a change that finished its item, its ask and the captured asks, between `base` and `tip`. */
const planned = { item: 'Oil the hinges', ask: 'Which oil is best' }
const landedIn = (project: string, asks: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const config = path.join(project, '..', 'jj.toml')
    yield* fs.writeFileString(config, 'user.name = "Test"\nuser.email = "test@example.invalid"\n')
    const jj = (...args: ReadonlyArray<string>) =>
      spawner
        .exitCode(
          ChildProcess.make('jj', args, { cwd: project, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', env: { JJ_CONFIG: config }, extendEnv: true }),
        )
        .pipe(Effect.map(code => assert.strictEqual(Number(code), 0, `jj ${args.join(' ')}`)))
    const plan = (box: string) =>
      fs.writeFileString(
        path.join(project, 'plans', 'work', 'hinges.md'),
        [
          '---',
          'work: plan',
          'id: pn000001',
          'workstream: ws000001',
          '---',
          '# Hinges',
          `- [${box}] ${planned.item} ^aaaa0002`,
          `- [ ] ${planned.ask} ^aaaa0003 state:open`,
          '',
        ].join('\n'),
      )
    yield* fs.makeDirectory(path.join(project, 'plans', 'work'), { recursive: true })
    yield* fs.writeFileString(path.join(project, 'plans', 'work', 'house.md'), ['---', 'work: workstream', 'id: ws000001', '---', '# House', ''].join('\n'))
    yield* plan(' ')
    yield* jj('git', 'init')
    yield* jj('commit', '-m', 'docs: the plan')
    yield* jj('bookmark', 'create', 'base', '-r', '@-')
    yield* plan('x')
    yield* jj('commit', '-m', ['feat: the hinges', '', ...['aaaa0002', 'aaaa0003', ...asks].map(id => `Work-Done: ${id}`)].join('\n'))
    yield* jj('bookmark', 'create', 'tip', '-r', '@-')
  })

const scene = sceneWith((made, threads) =>
  Effect.gen(function* () {
    const askOf = (thread: string, text: string) =>
      made.read(root, 'workstream.asks.capture', { thread, messages: [{ seq: 1, text }], apply: true }).pipe(
        Effect.flatMap(decodeCaptured),
        Effect.map(({ proposed }) => proposed[0].id),
      )
    const asks = { Secret: yield* askOf(threads.secret.id, words.Secret), Shared: yield* askOf(threads.shared.id, words.Shared) }
    // Recorded in the history, with the words of the ask as its title.
    yield* made.read(root, 'workstream.asks.subject', { id: asks.Secret, subject: 'the door', apply: true })
    yield* made.read(root, 'workstream.asks.subject', { id: asks.Shared, subject: 'the table', apply: true })

    return asks
  }),
)
const forDave: Invocation = { ...job, participant: { ...job.participant, onBehalfOf: dave.participant } }
const readers = [
  ...everyone.map(({ name, reads, who }) => ({ name, who, reads: [...reads] })),
  { name: 'job', who: job, reads: ['Secret', 'Shared'] },
  { name: 'job of a member', who: forDave, reads: ['Shared'] },
]
const inProject = { inProject: true }
const titles = ['Secret', 'Shared'] as const
const day = 24 * 3_600_000

describe('an ask is shown to who reads the thread it comes from', () => {
  it.live('on the board, in the list, by its id and in the history, with numbers over the rows shown', () =>
    boot(
      Effect.gen(function* () {
        const { prepared: asks, read, said, secret, shared } = yield* scene
        for (const { name, reads, who } of readers) {
          for (const operation of ['workstream.board', 'workstream.asks.list']) {
            const board = yield* read(who, operation).pipe(Effect.flatMap(decodeBoard))
            assert.strictEqual(board.rows.length, reads.length, `${name}: rows of ${operation}`)
            assert.strictEqual(
              Object.values(board.counts).reduce((sum, count) => sum + count, 0),
              reads.length,
              `${name}: numbers of ${operation}`,
            )
            assert.strictEqual(board.groups.flatMap(group => group.rows).length, reads.length, `${name}: groups of ${operation}`)
            assert.isTrue(
              board.groups.every(group => group.rows.length > 0),
              `${name}: an empty group of ${operation}`,
            )
            assert.strictEqual(board.threads.length, reads.length, `${name}: threads of ${operation}`)
          }
          const history = yield* read(who, 'workstream.history').pipe(Effect.flatMap(decodeHistory))
          assert.strictEqual(history.total, history.entries.length + history.more, `${name}: the number of changes`)
          for (const [title, thread] of [
            ['Secret', secret],
            ['Shared', shared],
          ] as const) {
            const may = reads.includes(title)
            for (const operation of ['workstream.board', 'workstream.asks.list', 'workstream.history']) {
              const answer = yield* said(who, operation)
              assert.strictEqual(answer.includes(words[title]), may, `${name}: ${operation} of ${title}`)
              if (!may) for (const id of [asks[title], thread.id]) assert.notInclude(answer, id, `${name}: ${operation} names ${title}`)
            }
            const got = yield* said(who, 'workstream.asks.get', { id: asks[title] })
            assert.strictEqual(got.includes(words[title]), may, `${name}: workstream.asks.get of ${title}`)
            if (!may) assert.strictEqual(got, 'OperationDenied', `${name}: workstream.asks.get of ${title}`)
          }
        }
        assert.strictEqual(yield* said(dave, 'workstream.asks.get', { id: 'zzzz2345' }), 'OperationFailed', 'the operation itself says there is none')
      }),
      inProject,
    ),
  )

  it.live('a limit counts the rows shown', () =>
    boot(
      Effect.gen(function* () {
        const { prepared: asks, read } = yield* scene
        const first = (who: Invocation) =>
          read(who, 'workstream.asks.list', { limit: 1 }).pipe(
            Effect.flatMap(decodeBoard),
            Effect.map(({ rows }) => rows.map(({ id }) => id)),
          )
        assert.deepStrictEqual(yield* first(root), [asks.Secret])
        assert.deepStrictEqual(yield* first(dave), [asks.Shared])
      }),
      inProject,
    ),
  )

  it.live('one linked to two threads is shown to who reads both, in the work of either as well', () =>
    boot(
      Effect.gen(function* () {
        const { prepared: asks, read, said, secret, shared } = yield* scene
        const sees = (who: Invocation) =>
          Effect.all([
            Effect.map(said(who, 'workstream.asks.list'), answer => answer.includes(words.Shared)),
            Effect.map(said(who, 'workstream.thread', { threadId: shared.id }), answer => answer.includes(asks.Shared)),
          ])
        assert.deepStrictEqual(yield* sees(dave), [true, true])
        yield* read(root, 'workstream.link', { threadId: secret.id, nodes: [asks.Shared] })
        assert.deepStrictEqual(yield* sees(dave), [false, false])
        assert.deepStrictEqual(yield* sees(alice), [true, true])
        const linked = yield* said(dave, 'workstream.unlink', { threadId: shared.id, nodes: ['abcd2345'] })
        assert.notInclude(linked, asks.Shared, 'the answer to a change says no more than the read')
      }),
      inProject,
    ),
  )

  it.live('one that waits too long is named to who reads it, and how fast asks close to who reads them all', () =>
    boot(
      Effect.gen(function* () {
        const { prepared: asks, read, said, secret } = yield* scene
        const fs = yield* FileSystem.FileSystem
        const { path } = yield* read(root, 'workstream.asks.get', { id: asks.Secret }).pipe(Effect.flatMap(decodePlace))
        const open = yield* fs.readFileString(path)
        yield* fs.writeFileString(path, open.replaceAll('state:open seen:#1', 'state:answered seen:#1 answer:#1'))
        const { proposed } = yield* read(root, 'workstream.asks.capture', {
          thread: secret.id,
          messages: [{ seq: 2, text: 'Please close the back window' }],
          apply: true,
        }).pipe(Effect.flatMap(decodeCaptured))
        yield* read(root, 'workstream.asks.close', { id: proposed[0].id, words: 'fine', by: 'owner', answer: '#1', apply: true })
        const input = { messages: [{ seq: 1, at: 1_000 }], now: 1_000 + 30 * day }
        for (const { name, reads, who } of readers) {
          const answer = yield* said(who, 'workstream.asks.stale', input)
          for (const title of titles) assert.strictEqual(answer.includes(words[title]), reads.includes(title), `${name}: ${title}`)
          assert.strictEqual(
            answer.includes(`"medianCloseMs":${30 * day}`),
            reads.includes('Secret') && reads.includes('Shared'),
            `${name}: how fast asks close`,
          )
        }
      }),
      inProject,
    ),
  )

  it.live('what landed names the asks it finished to who reads them, and a line of a plan to everyone', () =>
    boot(
      Effect.gen(function* () {
        const { prepared: asks, read, said } = yield* scene
        const { project } = yield* read(root, 'runtime.info').pipe(Effect.flatMap(decodeInfo))
        yield* landedIn(project, [asks.Secret, asks.Shared])
        for (const { name, reads, who } of readers) {
          const answer = yield* said(who, 'workstream.recap', { root: project, from: 'base', to: 'tip' })
          for (const title of titles) assert.strictEqual(answer.includes(words[title]), reads.includes(title), `${name}: ${title}`)
          assert.include(answer, planned.item, `${name}: an item of a plan`)
          assert.include(answer, planned.ask, `${name}: an ask of a plan`)
          assert.include(yield* said(who, 'workstream.board'), planned.ask, `${name}: an ask of a plan on the board`)
        }
      }),
      inProject,
    ),
  )

  it.live('a line of a plan names the threads that work on it, and what they ask, to who reads them', () =>
    boot(
      Effect.gen(function* () {
        const { read, said, secret, shared } = yield* scene
        const { project } = yield* read(root, 'runtime.info').pipe(Effect.flatMap(decodeInfo))
        yield* landedIn(project, [])
        const item = 'aaaa0002'
        const threads = { Secret: secret.id, Shared: shared.id }
        for (const title of titles) {
          yield* read(root, 'workstream.link', { threadId: threads[title], nodes: [item] })
          yield* read(agentOf(alice), 'questions.ask', {
            threadId: threads[title],
            wait: false,
            questions: [{ question: `${title} hinge?`, options: [{ label: 'a' }, { label: 'b' }] }],
          })
        }
        const asked = yield* read(alice, 'questions.list', { status: 'open' }).pipe(Effect.flatMap(decodeQuestions))
        for (const { id } of asked.filter(each => each.question.endsWith('hinge?'))) yield* read(alice, 'questions.link', { id, kind: 'check', value: item })
        for (const { name, reads, who } of readers) {
          const { rows, threads: linked } = yield* read(who, 'workstream.board').pipe(Effect.flatMap(decodeLinked))
          const row = rows.find(({ id }) => id === item)
          const readable = reads.map(title => threads[title === 'Secret' ? 'Secret' : 'Shared']).toSorted()
          assert.deepStrictEqual(row?.threads.map(({ id }) => id).toSorted(), readable, `${name}: the threads of the row`)
          assert.deepStrictEqual(linked.map(({ id }) => id).toSorted(), readable, `${name}: the threads of the board`)
          const waits = (row?.waitingQuestions ?? []).map(({ question }) => question).toSorted()
          // The row shows a person the questions that wait on them.
          if (who === alice) assert.deepStrictEqual(waits, ['Secret hinge?', 'Shared hinge?'])
          if (!reads.includes('Secret')) assert.notInclude(waits, 'Secret hinge?', `${name}: what the row waits on`)
          for (const title of titles) {
            const may = reads.includes(title)
            const whole = yield* said(who, 'workstream.board')
            assert.strictEqual(whole.includes(threads[title]), may, `${name}: the board names ${title}`)
            const work = yield* said(who, 'workstream.board', { threadId: threads[title] })
            assert.strictEqual(work.includes(planned.item), may, `${name}: what ${title} works on`)
          }
        }
      }),
      inProject,
    ),
  )

  it.live('one whose thread is deleted is the owner’s', () =>
    boot(
      Effect.gen(function* () {
        const { kernel, prepared: asks, said, shared } = yield* scene
        yield* kernel.invoke(threadsArchive, { thread: shared.id }).pipe(withInvocation(root))
        yield* kernel.invoke(threadsDelete, { threads: [shared.id], confirm: true }).pipe(withInvocation(root))
        const sees = (who: Invocation) => Effect.map(said(who, 'workstream.asks.list'), answer => answer.includes(asks.Shared))
        assert.isTrue(yield* sees(root))
        for (const who of [alice, dave, agentOf(dave), carol, guest]) assert.isFalse(yield* sees(who), who.participant.id)
      }),
      inProject,
    ),
  )
})
