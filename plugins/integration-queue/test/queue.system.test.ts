import { assert, describe, it } from '@effect/vitest'
import { inboxList } from '@notrecode/inbox/contracts'
import { withInvocation } from '@notrecode/kernel/invocation'
import { checksGet } from '@notrecode/project-checks/contracts'
import { messagesList } from '@notrecode/threads/contracts'
import { Effect, Fiber, Logger, Tracer } from 'effect'
import { integrationsCancel, integrationsEnqueue, integrationsList, landingEnqueue } from '../src/contracts.ts'
import { queueParkedKind } from '../src/notification.ts'
import {
  alice,
  asThread,
  boot,
  collect,
  database,
  initRepo,
  jj,
  platform,
  executable,
  git,
  preparedThread,
  recordingTracer,
  runSettled,
  seedEntries,
  seededEntry,
} from './harness.ts'

describe('integration queue (real jj)', () => {
  it.live(
    'lands two threads one after the other: the second rebases onto the first and its check sees the first file',
    () =>
      Effect.gen(function* () {
        const { root, command } = yield* initRepo
        // A batch of one: these two land one at a time, which is what serializes their start and settle times.
        const kernel = yield* boot({ filename: yield* database, batchSize: 1, declared: [{ id: 'has-a', command: '/bin/sh', args: ['-c', 'test -f a.txt'] }] })
        const first = yield* preparedThread(kernel, { root, title: 'first', file: 'a.txt', content: 'a\n', message: 'first lands a.txt' })
        const second = yield* preparedThread(kernel, { root, title: 'second', file: 'b.txt', content: 'b\n', message: 'second adds b.txt' })

        const watched = yield* collect(kernel, 2)
        yield* kernel.invoke(integrationsEnqueue, { thread: first.id }).pipe(withInvocation(asThread(first.id)))
        yield* kernel.invoke(integrationsEnqueue, { thread: second.id }).pipe(withInvocation(asThread(second.id)))
        const outcome = yield* Fiber.join(watched)

        const byThread = new Map([...outcome.latest.values()].map(entry => [entry.thread, entry]))
        assert.strictEqual(byThread.get(first.id)?.status, 'landed', 'the first thread landed')
        assert.strictEqual(byThread.get(second.id)?.status, 'landed', 'the second landed after rebasing onto the first')
        assert.deepStrictEqual(outcome.overlaps, [], 'never two landings on one target at once')
        const one = byThread.get(first.id)
        const two = byThread.get(second.id)
        assert.isAtLeast(two?.startedAt ?? 0, one?.settledAt ?? 0, 'the second started after the first settled')

        const log = yield* jj(command, ['log', '--no-graph', '-r', '::main', '-T', 'description.first_line() ++ "\\n"'], root)
        const lines = log.split('\n').filter(line => line.length > 0)
        assert.isBelow(lines.indexOf('second adds b.txt'), lines.indexOf('first lands a.txt'), "the second's commit sits above the first's")
      }).pipe(Effect.provide(platform)),
    60_000,
  )

  it.live(
    'a conflicted thread parks with the recovery in the thread, and the queue lands the clean thread after it',
    () =>
      Effect.gen(function* () {
        const { root, command } = yield* initRepo
        const kernel = yield* boot({ filename: yield* database, inbox: true })
        const first = yield* preparedThread(kernel, { root, title: 'first', file: 'README.md', content: 'first\n', message: 'first edits README' })
        const second = yield* preparedThread(kernel, { root, title: 'second', file: 'README.md', content: 'second\n', message: 'second edits README' })
        const third = yield* preparedThread(kernel, { root, title: 'third', file: 'c.txt', content: 'c\n', message: 'third adds c.txt' })

        const watched = yield* collect(kernel, 3)
        yield* kernel.invoke(integrationsEnqueue, { thread: first.id }).pipe(withInvocation(asThread(first.id)))
        yield* kernel.invoke(integrationsEnqueue, { thread: second.id }).pipe(withInvocation(asThread(second.id)))
        yield* kernel.invoke(integrationsEnqueue, { thread: third.id }).pipe(withInvocation(asThread(third.id)))
        const outcome = yield* Fiber.join(watched)

        const byThread = new Map([...outcome.latest.values()].map(entry => [entry.thread, entry]))
        assert.strictEqual(byThread.get(first.id)?.status, 'landed')
        const parked = byThread.get(second.id)
        assert.strictEqual(parked?.status, 'conflicted')
        assert.isAtLeast(parked?.conflicts.length ?? 0, 1, 'the conflict is reported on the entry')
        assert.strictEqual(byThread.get(third.id)?.status, 'landed', "a sibling's conflict does not park a clean thread")

        // The recovery is posted inside the run, after the row settles: wait for the run, not only for the entry.
        yield* runSettled(kernel, parked?.runId ?? '')
        const page = yield* kernel.invoke(messagesList, { thread: second.id, order: 'desc', limit: 20 })
        const text = page.messages
          .filter(message => message.author.id === 'service:integrations')
          .flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))
          .join('\n')
        assert.include(text, 'notre integrations enqueue', 'the thread got the recovery command')
        // The person who asked also got one neutral notification: the row appears without the queue knowing the inbox.
        const inbox = yield* kernel.invoke(inboxList, { status: 'all' }).pipe(withInvocation(alice))
        const notices = inbox.items.filter(item => item.notification?.kind === queueParkedKind.id)
        assert.deepStrictEqual(
          notices.map(item => ({ participant: item.participant.id, subject: item.notification?.subject.id })),
          [{ participant: 'alice', subject: parked?.id }],
        )
        // main carries the third thread's work, and the conflicted thread's revision never reached it.
        const landed = yield* jj(command, ['log', '--no-graph', '-r', '::main', '-T', 'description.first_line() ++ "\\n"'], root)
        assert.include(landed, 'third adds c.txt')
        assert.notInclude(landed, 'second edits README')
      }).pipe(Effect.provide(platform)),
    60_000,
  )

  it.live(
    'a failing check refuses the landing: the receipt is failed, main did not move, and the thread is told how to recover',
    () =>
      Effect.gen(function* () {
        const { root, command } = yield* initRepo
        const kernel = yield* boot({ filename: yield* database, declared: [{ id: 'no-bad', command: '/bin/sh', args: ['-c', 'test ! -f bad.txt'] }] })
        const mainBefore = yield* jj(command, ['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], root)
        const thread = yield* preparedThread(kernel, { root, title: 'bad', file: 'bad.txt', content: 'bad\n', message: 'adds bad.txt' })

        const watched = yield* collect(kernel, 1)
        yield* kernel.invoke(integrationsEnqueue, { thread: thread.id }).pipe(withInvocation(asThread(thread.id)))
        const outcome = yield* Fiber.join(watched)

        const entry = [...outcome.latest.values()][0]
        assert.strictEqual(entry?.status, 'refused')
        assert.isString(entry?.checkRunId)
        const receipt = yield* kernel.invoke(checksGet, { runId: entry?.checkRunId ?? '' })
        assert.strictEqual(receipt.status, 'failed')
        assert.strictEqual(yield* jj(command, ['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], root), mainBefore, 'the base did not move')

        const page = yield* kernel.invoke(messagesList, { thread: thread.id, order: 'desc', limit: 20 })
        const text = page.messages
          .filter(message => message.author.id === 'service:integrations')
          .flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))
          .join('\n')
        assert.include(text, 'notre checks get')
      }).pipe(Effect.provide(platform)),
    60_000,
  )

  it.live(
    'a checks run that dies refuses the landing with its cause and a recovery, and the base does not move',
    () =>
      Effect.gen(function* () {
        const { root, command } = yield* initRepo
        const kernel = yield* boot({ filename: yield* database, checksCrash: true })
        const mainBefore = yield* jj(command, ['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], root)
        const thread = yield* preparedThread(kernel, { root, title: 'crash', file: 'crashed.txt', content: 'crashed\n', message: 'adds crashed.txt' })

        const watched = yield* collect(kernel, 1)
        yield* kernel.invoke(integrationsEnqueue, { thread: thread.id }).pipe(withInvocation(asThread(thread.id)))
        const outcome = yield* Fiber.join(watched)

        const entry = [...outcome.latest.values()][0]
        assert.strictEqual(entry?.status, 'refused', 'a crashed checks run is not "skipped": the landing is refused')
        assert.isNull(entry?.checkRunId ?? null, 'no receipt was produced')
        assert.include(entry?.note ?? '', 'crashed')
        assert.strictEqual(yield* jj(command, ['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], root), mainBefore, 'the base did not move')

        const page = yield* kernel.invoke(messagesList, { thread: thread.id, order: 'desc', limit: 20 })
        const text = page.messages
          .filter(message => message.author.id === 'service:integrations')
          .flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))
          .join('\n')
        assert.include(text, 'the checks could not run', 'the thread is told the checks crashed')
        assert.include(text, 'notre integrations enqueue', 'the thread is told how to recover')
      }).pipe(Effect.provide(platform)),
    60_000,
  )

  it.live(
    'a project with no remote, no declared checks and no fleet lands through landing.enqueue: it lands locally and has nowhere to push',
    () =>
      Effect.gen(function* () {
        const { root, command } = yield* initRepo
        // The plugin's own defaults, which is what a fresh installation runs: no `fleet`, no `remote`, no declared checks.
        const kernel = yield* boot({ filename: yield* database })
        const thread = yield* preparedThread(kernel, { root, title: 'plain', file: 'plain.txt', content: 'plain\n', message: 'adds plain.txt' })
        const mainBefore = yield* jj(command, ['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], root)

        const watched = yield* collect(kernel, 1)
        yield* kernel.invoke(landingEnqueue, { thread: thread.id }).pipe(withInvocation(asThread(thread.id)))
        const outcome = yield* Fiber.join(watched)
        const entry = [...outcome.latest.values()][0]

        assert.strictEqual(entry?.status, 'landed', 'the thread landed with nothing configured')
        // No declared checks is data, not a refusal: the gate skips and the entry says why it landed untested.
        assert.include(entry?.note ?? '', 'declares no checks')
        // The base moved in this repository, and there is no remote for anything to have been pushed to.
        assert.notStrictEqual(yield* jj(command, ['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], root), mainBefore, 'main advanced locally')
        assert.include(
          yield* jj(command, ['log', '--no-graph', '-r', '::main', '-T', 'description.first_line() ++ "\n"'], root),
          'adds plain.txt',
          "the thread's revision is on main",
        )
        assert.strictEqual(yield* jj(command, ['git', 'remote', 'list'], root), '', 'no remote exists, so nothing was published')
      }).pipe(Effect.provide(platform)),
    60_000,
  )

  it.live(
    'a project whose origin holds main lands locally and leaves origin where it was: remote and fleet unset push nothing',
    () =>
      Effect.gen(function* () {
        const { root, command } = yield* initRepo
        const gitCommand = yield* executable('git')
        // A real remote: a bare repository the project's `origin` names, seeded with the base this landing starts from.
        const origin = `${root}-origin.git`
        yield* git(gitCommand, ['init', '--bare', '--initial-branch=main', origin], root)
        yield* jj(command, ['git', 'remote', 'add', 'origin', origin], root)
        yield* jj(command, ['git', 'push', '--bookmark', 'main'], root)
        const publishedBefore = yield* git(gitCommand, ['--git-dir', origin, 'rev-parse', 'refs/heads/main'], root)
        assert.strictEqual(
          publishedBefore,
          yield* jj(command, ['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], root),
          'the fixture starts with origin and the local base at one commit',
        )

        // The plugin's own defaults again: `remote` and `fleet` unset, so a landing is local and publishes nothing.
        const kernel = yield* boot({ filename: yield* database })
        const thread = yield* preparedThread(kernel, { root, title: 'origin', file: 'origin.txt', content: 'origin\n', message: 'adds origin.txt' })
        const watched = yield* collect(kernel, 1)
        yield* kernel.invoke(landingEnqueue, { thread: thread.id }).pipe(withInvocation(asThread(thread.id)))
        const outcome = yield* Fiber.join(watched)
        const entry = [...outcome.latest.values()][0]

        assert.strictEqual(entry?.status, 'landed', 'the thread landed with a remote configured')
        // The local base moved to the thread's revision.
        assert.notStrictEqual(yield* jj(command, ['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], root), publishedBefore, 'main advanced locally')
        assert.include(
          yield* jj(command, ['log', '--no-graph', '-r', '::main', '-T', 'description.first_line() ++ "\n"'], root),
          'adds origin.txt',
          "the thread's revision is on the local base",
        )
        // And the remote still holds the commit it had: no push happened anywhere.
        assert.strictEqual(
          yield* git(gitCommand, ['--git-dir', origin, 'rev-parse', 'refs/heads/main'], root),
          publishedBefore,
          'origin was not moved: a landing with `remote` unset publishes nothing',
        )
      }).pipe(Effect.provide(platform)),
    60_000,
  )

  it.live(
    'a landing starts one pump per target, not two: the run does not fork a second drain',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* boot({ filename: yield* database })
        const thread = yield* preparedThread(kernel, { root, title: 'one pump', file: 'pump.txt', content: 'pump\n', message: 'adds pump.txt' })
        const { spans, tracer } = recordingTracer()

        const watched = yield* collect(kernel, 1)
        yield* kernel.invoke(integrationsEnqueue, { thread: thread.id }).pipe(withInvocation(asThread(thread.id)), Effect.provideService(Tracer.Tracer, tracer))
        const outcome = yield* Fiber.join(watched)
        assert.strictEqual([...outcome.latest.values()][0]?.status, 'landed')

        // The entry settles inside the run; give the run's fiber its turns so a pump it forks would have started.
        yield* Effect.forEach(Array.from({ length: 8 }), () => Effect.yieldNow, { discard: true })
        const pumps = spans.filter(name => name === 'integration queue drain')
        assert.strictEqual(pumps.length, 1, `a landing runs one drain; saw ${pumps.length}`)
      }).pipe(Effect.provide(platform)),
    60_000,
  )

  it.live(
    'a recovery that cannot be posted is logged with its reason, not dropped silently',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* boot({ filename: yield* database, messagesFail: true })
        const first = yield* preparedThread(kernel, { root, title: 'first', file: 'README.md', content: 'first\n', message: 'first edits README' })
        const second = yield* preparedThread(kernel, { root, title: 'second', file: 'README.md', content: 'second\n', message: 'second edits README' })
        const logs: Array<string> = []
        const collector = Logger.make(options => {
          logs.push(String(options.message))
        })
        const capturing = <A, E>(effect: Effect.Effect<A, E>) => effect.pipe(Effect.provideService(Logger.CurrentLoggers, new Set([collector])))

        const watched = yield* collect(kernel, 2)
        yield* capturing(kernel.invoke(integrationsEnqueue, { thread: first.id }).pipe(withInvocation(asThread(first.id))))
        yield* capturing(kernel.invoke(integrationsEnqueue, { thread: second.id }).pipe(withInvocation(asThread(second.id))))
        const outcome = yield* Fiber.join(watched)

        const parked = [...outcome.latest.values()].find(entry => entry.thread === second.id)
        assert.strictEqual(parked?.status, 'conflicted')
        // The warning is logged inside the run, before it ends: wait for the run, not for the settled entry event.
        yield* runSettled(kernel, parked?.runId ?? '')
        assert.isTrue(
          logs.some(line => line.includes('the recovery was not posted')),
          `the unsent recovery is logged; saw ${JSON.stringify(logs)}`,
        )
      }).pipe(Effect.provide(platform)),
    60_000,
  )

  it.live(
    'a queued entry survives a restart and lands on the next boot',
    () =>
      Effect.gen(function* () {
        const { root, command } = yield* initRepo
        const filename = yield* database
        const thread = yield* Effect.scoped(
          Effect.gen(function* () {
            const kernel = yield* boot({ filename, paused: true })
            const prepared = yield* preparedThread(kernel, { root, title: 'durable', file: 'd.txt', content: 'd\n', message: 'adds d.txt' })
            yield* kernel.invoke(integrationsEnqueue, { thread: prepared.id }).pipe(withInvocation(asThread(prepared.id)))
            const queued = yield* kernel.invoke(integrationsList, { thread: prepared.id })

            assert.deepStrictEqual(
              queued.map(entry => entry.status),
              ['queued'],
              'a paused queue holds the entry',
            )
            return prepared.id
          }).pipe(Effect.provide(platform)),
        )
        const mainBefore = yield* jj(command, ['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], root)

        const kernel = yield* boot({ filename })
        const watched = yield* collect(kernel, 1)
        const outcome = yield* Fiber.join(watched)
        assert.strictEqual([...outcome.latest.values()][0]?.status, 'landed', 'the boot resumed the queue')
        assert.notStrictEqual(yield* jj(command, ['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], root), mainBefore)
        const listed = yield* kernel.invoke(integrationsList, { thread })
        assert.deepStrictEqual(
          listed.map(entry => entry.status),
          ['landed'],
        )
      }).pipe(Effect.provide(platform)),
    60_000,
  )

  it.live(
    'cancel takes any unique prefix of at least 8 characters, and refuses a short or shared one with its candidates',
    () =>
      Effect.gen(function* () {
        const filename = yield* database
        const kernel = yield* boot({ filename, paused: true })
        const first = 'aaaaaaaa-1111-4111-8111-111111111111'
        const second = 'aaaaaaaa-2222-4222-8222-222222222222'
        yield* seedEntries(filename, [seededEntry({ id: first, thread: 'thread-one' }), seededEntry({ id: second, thread: 'thread-two' })])

        const short = yield* Effect.flip(kernel.invoke(integrationsCancel, { id: 'aaaa' }))
        assert.strictEqual(short._tag, 'IntegrationIdInvalid')
        if (short._tag === 'IntegrationIdInvalid') {
          assert.strictEqual(short.reason, 'too-short')
          assert.include(short.hint, 'at least the first 8 characters')
        }

        const ambiguous = yield* Effect.flip(kernel.invoke(integrationsCancel, { id: 'aaaaaaaa' }))
        assert.strictEqual(ambiguous._tag, 'IntegrationIdInvalid')
        if (ambiguous._tag === 'IntegrationIdInvalid') {
          assert.strictEqual(ambiguous.reason, 'ambiguous')
          assert.deepStrictEqual([...ambiguous.matches], [first, second], 'the refusal names every candidate')
          assert.include(ambiguous.hint, first)
          assert.include(ambiguous.hint, second)
        }

        const prefixed = yield* kernel.invoke(integrationsCancel, { id: 'aaaaaaaa-2' })
        assert.strictEqual(prefixed.id, second)
        assert.strictEqual(prefixed.status, 'cancelled')
        const byFullId = yield* kernel.invoke(integrationsCancel, { id: first })
        assert.strictEqual(byFullId.status, 'cancelled', 'the full id still works')
        const missing = yield* Effect.flip(kernel.invoke(integrationsCancel, { id: 'deadbeef' }))
        assert.strictEqual(missing._tag, 'IntegrationNotFound')
      }).pipe(Effect.provide(platform)),
    60_000,
  )

  it.live(
    'cancels a queued entry and refuses to cancel it twice',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* boot({ filename: yield* database, paused: true })
        const thread = yield* preparedThread(kernel, { root, title: 'cancel', file: 'e.txt', content: 'e\n', message: 'adds e.txt' })
        const queued = yield* kernel.invoke(integrationsEnqueue, { thread: thread.id }).pipe(withInvocation(asThread(thread.id)))
        const cancelled = yield* kernel.invoke(integrationsCancel, { id: queued.id })
        assert.strictEqual(cancelled.status, 'cancelled')
        const again = yield* Effect.flip(kernel.invoke(integrationsCancel, { id: queued.id }))
        assert.strictEqual(again._tag, 'IntegrationNotCancellable')
        if (again._tag === 'IntegrationNotCancellable') assert.strictEqual(again.status, 'cancelled')
      }).pipe(Effect.provide(platform)),
    60_000,
  )
})
