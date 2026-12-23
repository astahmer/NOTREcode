import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { messagesSend } from '@notrecode/threads/contracts'
import { workspacesGet } from '@notrecode/workspace/contracts'
import { Duration, Effect, Fiber, FileSystem, Layer, Path, Ref, Schedule, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { SqlClient } from 'effect/sql'
import { type IntegrationEntry, integrationsCancel, integrationsEnqueue, integrationsList } from '../src/contracts.ts'
import { integrationQueuePlugin } from '../src/index.ts'
import { ThreadLanding } from '../src/landing-thread.ts'
import { makeEntryStore } from '../src/store.ts'

/**
 * R5a: a thread of the fleet's own repository lands through the fleet ledger, and settles from the verdict the ledger
 * records for its seq. Real jj workspaces and bare origins; the lander is the test, appending verdict rows as it would.
 */

const alice = human('alice', { correlationId: 'test' })
const env = {
  JJ_USER: 'Fleet Test',
  JJ_EMAIL: 'fleet@example.invalid',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
}

const sh = Effect.fn('fleet test run')(function* (command: string, args: ReadonlyArray<string>, cwd: string) {
  const ran = yield* captureProcess({ command, args, cwd, env, timeout: '30 seconds', maxBytes: 64 * 1024 })
  if (ran.exitCode !== 0) return yield* Effect.die(new Error(`${command} ${args.join(' ')}: ${ran.stderr}`))

  return ran.stdout.trim()
})

/** A jj repo whose origin is `origin`, and one thread workspace with a commit of its own; answers the workspace and its tip. */
const project = Effect.fn('fleet test project')(function* (input: {
  readonly directory: string
  readonly name: string
  readonly threads: ReadonlyArray<string>
}) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const origin = path.join(input.directory, `${input.name}.git`)
  const repo = path.join(input.directory, input.name)
  yield* sh('git', ['init', '-q', '--bare', origin], input.directory)
  yield* sh('jj', ['git', 'init', repo], input.directory)
  yield* fs.writeFileString(path.join(repo, 'base.txt'), 'base\n')
  yield* sh('jj', ['commit', '-m', 'base'], repo)
  yield* sh('jj', ['git', 'remote', 'add', 'origin', origin], repo)
  const workspaces = yield* Effect.forEach(input.threads, thread =>
    Effect.gen(function* () {
      const workspace = path.join(input.directory, `${input.name}-${thread}`)
      yield* sh('jj', ['workspace', 'add', '--name', thread, '-r', '@-', workspace], repo)
      yield* fs.writeFileString(path.join(workspace, `${thread}.txt`), `${thread}\n`)
      yield* sh('jj', ['commit', '-m', `work of ${thread}`], workspace)
      const tip = yield* sh('jj', ['log', '--no-graph', '-r', '@-', '-T', 'commit_id'], workspace)

      return [thread, { path: workspace, tip }] as const
    }),
  )

  return { origin, repo, workspaces: new Map(workspaces) }
})

const workspacesFixture = (paths: ReadonlyMap<string, string>) =>
  definePlugin({
    id: 'workspaces-fixture',
    version: '1.0.0',
    operations: [workspacesGet],
    setup: Effect.succeed([
      contribute(workspacesGet).impl({
        name: 'fixture',
        strength: 'default',
        run: input =>
          Effect.succeed({
            thread: input.thread,
            project: '/repo',
            name: `thread-${input.thread}`,
            path: paths.get(input.thread) ?? '/nowhere',
            base: 'main',
            vcs: 'jj' as const,
            createdAt: 0,
            repos: [],
          }),
      }),
    ]),
  })

/** Every message the queue posts, by thread: the proof of "one settle, one message". */
const messagesFixture = (posted: Ref.Ref<ReadonlyArray<{ readonly thread: string; readonly text: string }>>) =>
  definePlugin({
    id: 'messages-fixture',
    version: '1.0.0',
    operations: [messagesSend],
    setup: Effect.succeed([
      contribute(messagesSend).impl({
        name: 'fixture',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const text = input.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('')
            yield* Ref.update(posted, all => [...all, { thread: input.thread, text }])

            return {
              id: `m-${input.thread}`,
              thread: input.thread,
              seq: 1,
              parts: input.parts,
              author: { id: 'queue', kind: 'service' as const, installation: null },
              onBehalfOf: null,
              correlationId: 'test',
              at: 0,
            }
          }),
      }),
    ]),
  })

/**
 * One scratch world: the fleet's repo with the threads a case names, and an empty ledger. `other` adds a second project
 * with thread `o1`. A thread costs four `jj` runs, so a case names only the ones it lands.
 */
const world = Effect.fn('fleet test world')(function* (input: { readonly threads: ReadonlyArray<string>; readonly other?: ReadonlyArray<string> }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-thread-' })
  const fleetRepo = yield* project({ directory, name: 'fleet', threads: input.threads })
  const other = input.other === undefined ? undefined : yield* project({ directory, name: 'other', threads: input.other })
  const ledger = path.join(directory, 'landq', 'ledger.tsv')
  const queue = path.join(directory, 'landq', 'land-queue.txt')
  yield* fs.makeDirectory(path.dirname(ledger), { recursive: true })
  yield* fs.writeFileString(ledger, '')
  yield* fs.writeFileString(queue, '')
  const paths = new Map([...fleetRepo.workspaces, ...(other?.workspaces ?? [])].map(([thread, workspace]) => [thread, workspace.path]))
  const posted = yield* Ref.make<ReadonlyArray<{ readonly thread: string; readonly text: string }>>([])
  const filename = path.join(directory, 'integrations.db')
  const fleet = { queue, ledger, repo: fleetRepo.repo, settleSeconds: 5 }
  // The database lives as long as the caller's scope, like the kernel booted on it.
  const boot = (options: { readonly paused?: boolean } = {}) =>
    Effect.flatMap(Layer.build(SqlitePlatform.node({ filename })), database =>
      makeKernel([runsPlugin(), workspacesFixture(paths), messagesFixture(posted), integrationQueuePlugin({ paused: options.paused ?? false, fleet })]).pipe(
        Effect.provideContext(database),
      ),
    )
  const verdict = (seq: number, bookmark: string, state: string, detail: string) =>
    fs.writeFileString(ledger, `${String(seq)}\t2026-12-22 10:00:00\t${bookmark}\t${state}\t${detail}\n`, { flag: 'a' })
  const rows = Effect.map(fs.readFileString(ledger), text =>
    text
      .split('\n')
      .filter(line => line !== '')
      .map(line => line.split('\t')),
  )
  const originRef = (bookmark: string) => sh('git', ['--git-dir', fleetRepo.origin, 'rev-parse', '--verify', '--quiet', `refs/heads/${bookmark}`], directory)

  return { fleetRepo, other, ledger, posted, filename, boot, verdict, rows, originRef, directory }
})

const entryOf = (kernel: KernelShape, thread: string) => Effect.map(kernel.invoke(integrationsList, { thread }), entries => entries.at(-1))

/** Waits, in real time, until the thread's last entry satisfies `done`: the watch or the timer settles it. */
const until = (kernel: KernelShape, thread: string, done: (entry: IntegrationEntry | undefined) => boolean) =>
  entryOf(kernel, thread).pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced('20 millis') }),
    Effect.timeoutOrElse({ duration: '15 seconds', orElse: () => Effect.die(new Error(`thread ${thread} never settled`)) }),
  )

const enqueue = (kernel: KernelShape, thread: string, expectedSourceCommit?: string) =>
  kernel.invoke(integrationsEnqueue, { thread, ...(expectedSourceCommit === undefined ? {} : { expectedSourceCommit }) }).pipe(withInvocation(alice))

const cancel = (kernel: KernelShape, id: string) => kernel.invoke(integrationsCancel, { id }).pipe(withInvocation(alice))

const statesOf = (rows: ReadonlyArray<ReadonlyArray<string>>, bookmark: string) => rows.filter(row => row[2] === bookmark).map(row => row[3])

const messagesOf = (posted: ReadonlyArray<{ readonly thread: string; readonly text: string }>, thread: string, prefix: string) =>
  posted.filter(message => message.thread === thread && message.text.startsWith(prefix)).length

/** The cases share nothing (each has its own directory, origin, database and ledger) and mostly wait on the ledger's one-second debounce. */
describe.concurrent('a thread of the fleet repo lands through the fleet (R5a)', () => {
  it.live(
    '(a, g) hands over the tip staged at enqueue and settles each verdict: pushed, refused, cancelled; a host failure is no verdict',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const w = yield* world({ threads: ['t1aaaaaaaa', 't2bbbbbbbb', 't3cccccccc', 't4dddddddd'] })
        const kernel = yield* w.boot()
        const threads = ['t1aaaaaaaa', 't2bbbbbbbb', 't3cccccccc', 't4dddddddd']
        const entries = yield* Effect.forEach(threads, thread => enqueue(kernel, thread))
        assert.deepStrictEqual(
          entries.map(entry => entry.status),
          ['running', 'running', 'running', 'running'],
        )
        const queued = (yield* w.rows).filter(row => row[3] === 'queued')
        assert.deepStrictEqual(
          queued.map(row => [row[0], row[2]]),
          threads.map((thread, index) => [String(index + 1), `t-${thread.slice(0, 8)}`]),
        )
        assert.match(queued[0]?.[4] ?? '', new RegExp(`^by=thread-t1aaaaaaaa entry=${entries[0]?.id ?? ''}$`, 'u'))

        // (g) The thread moves on: the bookmark on origin stays at the tip the enqueue staged.
        const t1 = w.fleetRepo.workspaces.get('t1aaaaaaaa')
        yield* fs.writeFileString(`${t1?.path ?? ''}/later.txt`, 'later\n')
        yield* sh('jj', ['commit', '-m', 'later work'], t1?.path ?? '')
        assert.strictEqual(yield* w.originRef('t-t1aaaaaa'), t1?.tip)

        yield* w.verdict(1, 't-t1aaaaaa', 'pushed', '(git batch of 1) 8f3a2c1d gate 3m12s')
        yield* w.verdict(2, 't-t2bbbbbb', 'refused', 'red tests reds=tests; first new: apps/a.test.ts > breaks')
        yield* w.verdict(3, 't-t3cccccc', 'host-failed', 'the host ran out of memory')
        yield* w.verdict(4, 't-t4dddddd', 'cancelled', 'by lead')
        const settled = yield* Effect.forEach(threads, thread => until(kernel, thread, entry => entry?.status !== 'running' || thread === 't3cccccccc'))
        assert.deepStrictEqual(
          settled.map(entry => entry?.status),
          ['landed', 'refused', 'running', 'cancelled'],
        )
        // The consumer requeues a seq whose host failed, and it gates again.
        yield* w.verdict(3, 't-t3cccccc', 'queued', 'requeued after host failure')
        yield* w.verdict(3, 't-t3cccccc', 'pushed', '(git batch of 1) 9b4d2e1f gate 2m01s')
        assert.strictEqual((yield* until(kernel, 't3cccccccc', entry => entry?.status === 'landed'))?.status, 'landed')
        assert.match(settled[0]?.note ?? '', /seq 1 at 8f3a2c1d/u)
        assert.match(settled[1]?.note ?? '', /apps\/a\.test\.ts > breaks/u)
        assert.deepStrictEqual(settled[1]?.failedChecks, ['tests'])
        const landedMessages = (yield* Ref.get(w.posted)).filter(message => message.thread === 't1aaaaaaaa' && message.text.startsWith('landed'))
        assert.strictEqual(landedMessages.length, 1)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    '(b, c, d) settles once across a restart, a crash before the seq was stored, and a verdict seen twice',
    () =>
      Effect.gen(function* () {
        const w = yield* world({ threads: ['t1aaaaaaaa', 't2bbbbbbbb', 't3cccccccc'] })
        // (b) Enqueued under one server, the verdict arrives while it is down, the next one settles it once.
        const first = yield* Effect.scoped(Effect.flatMap(w.boot(), kernel => enqueue(kernel, 't1aaaaaaaa')))
        assert.strictEqual(first.status, 'running')
        yield* w.verdict(1, 't-t1aaaaaa', 'pushed', '(git batch of 1) 8f3a2c1d gate 3m12s')

        // (c) A crash after the push and the ledger write, before the store took the seq: the row names the entry.
        const crashed: IntegrationEntry = {
          ...first,
          id: 'crashed-entry-0001',
          thread: 't2bbbbbbbb',
          status: 'queued',
          attempts: 0,
          startedAt: null,
          runId: null,
          note: null,
        }
        yield* Effect.scoped(
          Effect.gen(function* () {
            const store = makeEntryStore(yield* SqlClient.SqlClient)
            yield* store.insertFleet(crashed, { bookmark: 't-t2bbbbbb', sourceCommit: w.fleetRepo.workspaces.get('t2bbbbbbbb')?.tip ?? '' })
          }).pipe(Effect.provide(SqlitePlatform.node({ filename: w.filename }))),
        )
        yield* w.verdict(2, 't-t2bbbbbb', 'queued', `by=thread-t2bbbbbbbb entry=${crashed.id}`)

        const kernel = yield* w.boot()
        assert.strictEqual((yield* until(kernel, 't1aaaaaaaa', entry => entry?.status === 'landed'))?.status, 'landed')
        const resumed = yield* until(kernel, 't2bbbbbbbb', entry => entry?.status === 'running')
        assert.strictEqual(resumed?.attempts, 1)
        assert.deepStrictEqual(
          (yield* w.rows).filter(row => row[2] === 't-t2bbbbbb').map(row => row[3]),
          ['queued'],
        )

        // (d) The same verdict again (a watch event and a timer tick both read it): still one settle, one message. An
        // enqueue runs a full settle pass before it answers, so the duplicate has been read once it returns.
        yield* w.verdict(1, 't-t1aaaaaa', 'pushed', '(git batch of 1) 8f3a2c1d gate 3m12s')
        assert.strictEqual((yield* enqueue(kernel, 't3cccccccc')).status, 'running')
        const landed = (yield* Ref.get(w.posted)).filter(message => message.thread === 't1aaaaaaaa' && message.text.startsWith('landed'))
        assert.strictEqual(landed.length, 1)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    '(f, i) cancel drops a queued line, answers a gating one honestly, and a requeue reuses t-<thread8> behind the gate',
    () =>
      Effect.gen(function* () {
        const w = yield* world({ threads: ['t1aaaaaaaa'] })
        const kernel = yield* w.boot()
        const queued = yield* enqueue(kernel, 't1aaaaaaaa')
        const dropped = yield* cancel(kernel, queued.id)
        assert.strictEqual(dropped.status, 'cancelled')
        assert.deepStrictEqual(
          (yield* w.rows).map(row => row[3]),
          ['queued', 'cancelled'],
        )

        const gating = yield* enqueue(kernel, 't1aaaaaaaa')
        assert.strictEqual(gating.status, 'running')
        yield* w.verdict(2, 't-t1aaaaaa', 'running', 'batch of 1 on cachyos (lane 2)')
        const answered = yield* cancel(kernel, gating.id)
        assert.strictEqual(answered.status, 'running')
        assert.match(answered.note ?? '', /a running gate cannot be stopped from the ledger/u)

        // (i) A second entry of the same thread waits behind the gating line instead of rewriting it.
        yield* w.verdict(2, 't-t1aaaaaa', 'pushed', '(git batch of 1) 8f3a2c1d gate 3m12s')
        assert.strictEqual((yield* until(kernel, 't1aaaaaaaa', entry => entry?.status === 'landed'))?.status, 'landed')
        yield* w.verdict(3, 't-t1aaaaaa', 'queued', 'by=lead')
        const before = yield* w.originRef('t-t1aaaaaa')
        const waiting = yield* enqueue(kernel, 't1aaaaaaaa')
        assert.strictEqual(waiting.status, 'queued')
        assert.match(waiting.note ?? '', /waits for fleet seq 3/u)
        assert.strictEqual(yield* w.originRef('t-t1aaaaaa'), before)
        yield* w.verdict(3, 't-t1aaaaaa', 'refused', 'red tests')
        const handed = yield* until(kernel, 't1aaaaaaaa', entry => entry?.status === 'running')
        assert.isNull(handed?.note ?? null)
        assert.deepStrictEqual(
          (yield* w.rows).filter(row => row[3] === 'queued').map(row => row[0]),
          ['1', '2', '3', '4'],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    '(f) a cancel racing the hand-over waits for it, then cancels the seq it queued',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const w = yield* world({ threads: ['t1aaaaaaaa'] })
        const started = path.join(w.directory, 'push-started')
        const go = path.join(w.directory, 'push-go')
        const hook = path.join(w.fleetRepo.origin, 'hooks', 'pre-receive')
        yield* fs.writeFileString(hook, `#!/bin/sh\ncat >/dev/null\ntouch '${started}'\nwhile [ ! -f '${go}' ]; do sleep 0.05; done\n`)
        yield* fs.chmod(hook, 0o755)
        const kernel = yield* w.boot()
        const enqueuing = yield* Effect.forkChild(enqueue(kernel, 't1aaaaaaaa'))
        yield* fs.exists(started).pipe(Effect.repeat({ until: Boolean, schedule: Schedule.spaced('50 millis') }))
        const entry = yield* entryOf(kernel, 't1aaaaaaaa')
        const cancelling = yield* Effect.forkChild(cancel(kernel, entry?.id ?? ''))
        yield* until(kernel, 't1aaaaaaaa', each => each?.note?.startsWith('cancel requested') === true || each?.status === 'cancelled')
        yield* fs.writeFileString(go, '')
        yield* Fiber.join(enqueuing)
        yield* Fiber.join(cancelling)
        assert.strictEqual((yield* entryOf(kernel, 't1aaaaaaaa'))?.status, 'cancelled')
        assert.deepStrictEqual(statesOf(yield* w.rows, 't-t1aaaaaa'), ['queued', 'cancelled'])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    '(f) a cancel after a crash between the ledger write and the store write cancels the seq the ledger names',
    () =>
      Effect.gen(function* () {
        const w = yield* world({ threads: ['t1aaaaaaaa'] })
        const kernel = yield* w.boot({ paused: true })
        const entry = yield* enqueue(kernel, 't1aaaaaaaa')
        assert.strictEqual(entry.status, 'queued')
        yield* w.verdict(1, 't-t1aaaaaa', 'queued', `by=thread-t1aaaaaaaa entry=${entry.id}`)
        assert.strictEqual((yield* cancel(kernel, entry.id)).status, 'cancelled')
        assert.deepStrictEqual(statesOf(yield* w.rows, 't-t1aaaaaa'), ['queued', 'cancelled'])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    '(f) a held queue cancels one line without handing over the others',
    () =>
      Effect.gen(function* () {
        const w = yield* world({ threads: ['t1aaaaaaaa', 't2bbbbbbbb'] })
        const kernel = yield* w.boot({ paused: true })
        const first = yield* enqueue(kernel, 't1aaaaaaaa')
        yield* enqueue(kernel, 't2bbbbbbbb')
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* makeEntryStore(yield* SqlClient.SqlClient).handedOver(first.id, 1, 0)
          }).pipe(Effect.provide(SqlitePlatform.node({ filename: w.filename }))),
        )
        yield* w.verdict(1, 't-t1aaaaaa', 'queued', `by=thread-t1aaaaaaaa entry=${first.id}`)
        yield* w.verdict(1, 't-t1aaaaaa', 'pushed', '(git batch of 1) 8f3a2c1d gate 3m12s')
        assert.strictEqual((yield* cancel(kernel, first.id)).status, 'landed')
        assert.deepStrictEqual(statesOf(yield* w.rows, 't-t2bbbbbb'), [])
        assert.strictEqual((yield* entryOf(kernel, 't2bbbbbbbb'))?.status, 'queued')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'a refusal the consumer excuses reopens the entry, and settles it with the verdict that follows, unless a newer entry exists',
    () =>
      Effect.gen(function* () {
        const w = yield* world({ threads: ['t1aaaaaaaa', 't2bbbbbbbb'] })
        const kernel = yield* w.boot()
        yield* enqueue(kernel, 't1aaaaaaaa')
        const older = yield* enqueue(kernel, 't2bbbbbbbb')
        yield* w.verdict(1, 't-t1aaaaaa', 'refused', 'red tests reds=tests; first new: apps/a.test.ts > breaks')
        yield* w.verdict(2, 't-t2bbbbbb', 'refused', 'red tests reds=tests; first new: apps/b.test.ts > breaks')
        yield* until(kernel, 't1aaaaaaaa', entry => entry?.status === 'refused')
        yield* until(kernel, 't2bbbbbbbb', entry => entry?.status === 'refused')
        const newer = yield* enqueue(kernel, 't2bbbbbbbb')
        assert.strictEqual(newer.status, 'running')

        yield* w.verdict(1, 't-t1aaaaaa', 'queued', 'excused: main red? apps/a.test.ts > breaks')
        yield* w.verdict(2, 't-t2bbbbbb', 'queued', 'excused: main red? apps/b.test.ts > breaks')
        assert.strictEqual((yield* until(kernel, 't1aaaaaaaa', entry => entry?.status === 'running'))?.status, 'running')
        yield* w.verdict(1, 't-t1aaaaaa', 'pushed', '(git batch of 1) 8f3a2c1d gate 3m12s')
        yield* w.verdict(2, 't-t2bbbbbb', 'pushed', '(git batch of 1) 7e2b1a0c gate 3m12s')
        assert.strictEqual((yield* until(kernel, 't1aaaaaaaa', entry => entry?.status === 'landed'))?.status, 'landed')
        const posted = yield* Ref.get(w.posted)
        assert.strictEqual(messagesOf(posted, 't1aaaaaaaa', 'The fleet took seq 1 back'), 1)
        assert.strictEqual(messagesOf(posted, 't1aaaaaaaa', 'landed'), 1)

        // The older entry of t2 stays refused: its thread moved on to a newer entry.
        const t2 = yield* kernel.invoke(integrationsList, { thread: 't2bbbbbbbb' })
        assert.deepStrictEqual(
          t2.map(entry => [entry.id, entry.status]),
          [
            [older.id, 'refused'],
            [newer.id, 'running'],
          ],
        )
        assert.strictEqual(messagesOf(posted, 't2bbbbbbbb', 'The fleet took'), 0)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'a refusal excused while the server is down still reopens and lands after the restart',
    () =>
      Effect.gen(function* () {
        const w = yield* world({ threads: ['t1aaaaaaaa'] })
        yield* Effect.scoped(
          Effect.gen(function* () {
            const kernel = yield* w.boot()
            yield* enqueue(kernel, 't1aaaaaaaa')
            yield* w.verdict(1, 't-t1aaaaaa', 'refused', 'red tests reds=tests; first new: apps/a.test.ts > breaks')
            yield* until(kernel, 't1aaaaaaaa', entry => entry?.status === 'refused')
          }),
        )
        yield* w.verdict(1, 't-t1aaaaaa', 'queued', 'excused: main red? apps/a.test.ts > breaks')
        yield* w.verdict(1, 't-t1aaaaaa', 'pushed', '(git batch of 1) 8f3a2c1d gate 3m12s')
        const kernel = yield* w.boot()
        assert.strictEqual((yield* until(kernel, 't1aaaaaaaa', entry => entry?.status === 'landed'))?.status, 'landed')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'a refusal whose rows the ledger lost stays refused and tells nobody',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const w = yield* world({ threads: ['t1aaaaaaaa', 't2bbbbbbbb', 't3cccccccc'] })
        const kernel = yield* w.boot()
        yield* enqueue(kernel, 't1aaaaaaaa')
        yield* enqueue(kernel, 't2bbbbbbbb')
        yield* w.verdict(1, 't-t1aaaaaa', 'refused', 'red tests reds=tests; first new: apps/a.test.ts > breaks')
        yield* until(kernel, 't1aaaaaaaa', entry => entry?.status === 'refused')

        // A truncated or rotated ledger: seq 1 has no row left, seq 2 lands, so a settle pass runs over the refusal.
        const kept = (yield* w.rows).filter(row => row[0] !== '1')
        yield* fs.writeFileString(w.ledger, kept.map(row => `${row.join('\t')}\n`).join(''))
        yield* w.verdict(2, 't-t2bbbbbb', 'pushed', '(git batch of 1) 7e2b1a0c gate 3m12s')
        yield* until(kernel, 't2bbbbbbbb', entry => entry?.status === 'landed')
        // A cancel takes the settle permit, so it returns only after that pass is over.
        yield* cancel(kernel, (yield* enqueue(kernel, 't3cccccccc')).id)

        assert.strictEqual((yield* entryOf(kernel, 't1aaaaaaaa'))?.status, 'refused')
        assert.strictEqual(messagesOf(yield* Ref.get(w.posted), 't1aaaaaaaa', 'The fleet took'), 0)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'refuses a conflicted or undescribed stack, describes an undescribed tip, and parks a pin the workspace moved from',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const w = yield* world({ threads: ['t1aaaaaaaa', 't2bbbbbbbb', 't3cccccccc', 't4dddddddd'] })
        const kernel = yield* w.boot({ paused: true })
        const at = (thread: string) => w.fleetRepo.workspaces.get(thread)?.path ?? ''

        // A conflicted commit: B rewrites base.txt on top of A, which rewrote it too.
        const t1 = at('t1aaaaaaaa')
        yield* fs.writeFileString(`${t1}/base.txt`, 'A\n')
        yield* sh('jj', ['commit', '-m', 'A'], t1)
        const a = yield* sh('jj', ['log', '--no-graph', '-r', '@-', '-T', 'change_id'], t1)
        yield* sh('jj', ['new', '@--', '-m', 'B'], t1)
        yield* fs.writeFileString(`${t1}/base.txt`, 'B\n')
        yield* sh('jj', ['rebase', '-r', '@', '-d', a], t1)
        const conflicted = yield* sh('jj', ['log', '--no-graph', '-r', '@', '-T', 'commit_id'], t1)
        const refusedConflict = yield* Effect.flip(enqueue(kernel, 't1aaaaaaaa'))
        assert.include(refusedConflict.message, `commit ${conflicted.slice(0, 12)} has a conflict`)

        // An undescribed commit below the tip: refused with the command that describes it.
        const t2 = at('t2bbbbbbbb')
        yield* sh('jj', ['describe', '-r', '@-', '-m', ''], t2)
        const bare = yield* sh('jj', ['log', '--no-graph', '-r', '@-', '-T', 'commit_id'], t2)
        yield* fs.writeFileString(`${t2}/top.txt`, 'top\n')
        yield* sh('jj', ['commit', '-m', 'top'], t2)
        const refusedBare = yield* Effect.flip(enqueue(kernel, 't2bbbbbbbb'))
        assert.include(refusedBare.message, `commit ${bare.slice(0, 12)} has no description`)
        assert.include(refusedBare.hint, `jj describe -r ${bare.slice(0, 12)} -m`)
        assert.deepStrictEqual(yield* w.rows, [])
        assert.deepStrictEqual(yield* kernel.invoke(integrationsList, { thread: 't1aaaaaaaa' }), [])
        assert.deepStrictEqual(yield* kernel.invoke(integrationsList, { thread: 't2bbbbbbbb' }), [])

        // An undescribed tip with no pin takes the entry's description, as the pump gives it.
        const t3 = at('t3cccccccc')
        yield* sh('jj', ['describe', '-r', '@-', '-m', ''], t3)
        const described = yield* enqueue(kernel, 't3cccccccc')
        assert.strictEqual(described.status, 'queued')
        assert.strictEqual(yield* sh('jj', ['log', '--no-graph', '-r', '@-', '-T', 'description'], t3), described.description)

        // A pin is the working copy a reviewer saw: once the workspace moves, the entry parks and nothing is queued.
        const t4 = at('t4dddddddd')
        const reviewed = yield* sh('jj', ['log', '--no-graph', '-r', '@', '-T', 'commit_id'], t4)
        yield* fs.writeFileString(`${t4}/after-review.txt`, 'later\n')
        const parked = yield* enqueue(kernel, 't4dddddddd', reviewed)
        assert.strictEqual(parked.status, 'refused')
        assert.match(parked.note ?? '', /the expected source moved since it was reviewed/u)
        yield* sh('jj', ['describe', '-m', 'after review'], t4)
        const current = yield* sh('jj', ['log', '--no-graph', '-r', '@', '-T', 'commit_id'], t4)
        assert.strictEqual((yield* enqueue(kernel, 't4dddddddd', current)).status, 'queued')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    '(h) a thread of another project keeps the local pump, even with `fleet` set',
    () =>
      Effect.gen(function* () {
        const w = yield* world({ threads: [], other: ['o1eeeeeeee'] })
        const kernel = yield* w.boot({ paused: true })
        const entry = yield* enqueue(kernel, 'o1eeeeeeee')
        assert.strictEqual(entry.status, 'queued')
        assert.deepStrictEqual(yield* w.rows, [])
        const listed = yield* sh('git', ['--git-dir', w.other?.origin ?? '', 'for-each-ref', '--format=%(refname)'], w.directory)
        assert.strictEqual(listed, '')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it('names one repository by its origin, whatever URL form it is cloned with', () => {
    const forms = [
      'git@github.com:Owner/Repo.git',
      'ssh://git@github.com/owner/repo',
      'https://github.com/owner/repo/',
      'https://user@github.com/owner/repo.git',
    ]
    assert.deepStrictEqual(new Set(forms.map(ThreadLanding.repoIdentity)), new Set(['github.com/owner/repo']))
    assert.notStrictEqual(ThreadLanding.repoIdentity('git@github.com:owner/other.git'), 'github.com/owner/repo')
  })

  it.effect('(e) a missed watch event only delays the settle: the timer reads the ledger again', () =>
    Effect.gen(function* () {
      const settles = yield* Ref.make(0)
      const fiber = yield* Effect.forkChild(
        ThreadLanding.settleTriggers({ watch: Stream.never, every: Duration.seconds(60), settle: Ref.update(settles, count => count + 1) }),
      )
      yield* TestClock.adjust(Duration.seconds(1))
      assert.strictEqual(yield* Ref.get(settles), 1, 'once at boot')
      yield* TestClock.adjust(Duration.seconds(60))
      assert.strictEqual(yield* Ref.get(settles), 2, 'and once per period with no watch event')
      yield* Fiber.interrupt(fiber)
    }),
  )
})
