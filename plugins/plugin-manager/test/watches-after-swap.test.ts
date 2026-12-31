import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, FileSystem, Option, Queue, Schedule, Schema, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { scratch, session } from './harness.ts'

/** Work that lasts until its caller lets go: what keeps the machine awake here. */
const work = defineOperation({
  id: 'fixture.work',
  kind: 'mutation',
  description: 'Fixture: works until it is interrupted.',
  input: Schema.Struct({}),
  output: Schema.Void,
})
const worker = definePlugin({
  id: 'fixture-worker',
  version: '1.0.0',
  operations: [work],
  setup: Effect.succeed([contribute(work).impl({ name: 'work', run: () => Effect.never })]),
})

const WithId = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))

/**
 * A checkout with one commit, for the watch that follows it. Outside this repository: inside it, jj finds this repository
 * above the checkout, and the landing queue then read main's newest commit as the line to land.
 */
const checkoutIn = Effect.fn('checkout in')(function* () {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-watched-' })
  yield* fs.writeFileString(`${directory}/kept.txt`, 'kept\n')
  const git = (...args: ReadonlyArray<string>) =>
    spawner.string(
      ChildProcess.make('git', ['-C', directory, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.invalid', '-c', 'commit.gpgsign=false', ...args]),
    )
  yield* git('init', '--quiet', '--initial-branch=main')
  yield* git('add', '.')
  yield* git('commit', '--quiet', '-m', 'first')

  return { directory, edit: fs.writeFileString(`${directory}/kept.txt`, 'edited\n') }
})

const plugins = [
  'threads',
  'goals',
  'integration-queue',
  'comments',
  'ai-accounts',
  'budgets',
  'keep-awake',
  'participants',
  'backlog',
  'watchtower',
  'agent-mail',
  'plugin-manager',
  'triggers',
  'annotations',
]

/**
 * A settings write replaces every plugin while pages keep their live views open. A watch whose changes travel inside its
 * plugin then listens to the old plugin, which nobody writes to any more, and the page shows the old value until a reload.
 */
describe('live views after the plugins were replaced', () => {
  it.live(
    'each watch still tells of a change made after the swap',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const checkout = yield* checkoutIn()
        const settings = {
          'integration-queue': { enabled: true, config: { paused: true } },
          'keep-awake': {
            enabled: true,
            config: { watched: [{ operation: work.id, label: 'the fixture' }], commands: { caffeinate: 'true', systemdInhibit: 'true' } },
          },
          'plugin-manager': { enabled: true, config: { updates: { checkout: checkout.directory } } },
          watchtower: { enabled: true, config: { sources: [] } },
        }
        yield* fs.makeDirectory(dirs.home)
        yield* fs.writeFileString(
          `${dirs.home}/config.json`,
          JSON.stringify({ plugins: { builtin: { ...Object.fromEntries(plugins.map(id => [id, { enabled: true }])), ...settings } } }),
        )
        const use = Effect.gen(function* () {
          const kernel = yield* Kernel
          const call = (operation: string, input: Schema.Json) => kernel.invokeEncoded(operation, input)
          const { id: thread } = yield* Effect.flatMap(call('threads.create', { title: 'Watched' }), WithId)
          yield* call('accounts.add', { id: 'watched', kind: 'api', provider: 'fixture', secret: 'secret:FIXTURE' })
          yield* call('goals.create', { threadId: thread, objective: 'Stay heard', start: false })
          yield* call('workspaces.create', { thread, project: checkout.directory })
          const landing = Effect.flatMap(call('integrations.enqueue', { thread }), WithId)
          let round = 0
          const next = () => String((round += 1))

          /** Each watch with a change it must tell of. Repeating a change makes a new one. */
          const watches: ReadonlyArray<{ readonly id: string; readonly input?: Schema.Json; readonly change: Effect.Effect<unknown, unknown, Scope.Scope> }> = [
            {
              id: 'goals.watch',
              input: { threadId: thread },
              change: Effect.suspend(() => call('goals.update', { threadId: thread, objective: `Stay heard ${next()}` })),
            },
            { id: 'integrations.watch', change: Effect.flatMap(landing, ({ id }) => call('integrations.cancel', { id })) },
            {
              id: 'comments.watch',
              input: { thread },
              change: Effect.suspend(() => call('comments.add', { thread, path: 'kept.txt', line: 1, text: next() })),
            },
            { id: 'accounts.watch', change: Effect.andThen(call('accounts.disable', { account: 'watched' }), call('accounts.enable', { account: 'watched' })) },
            {
              id: 'budgets.watch',
              change: Effect.suspend(() =>
                call('budgets.set', { budget: { id: 'watched', scope: 'installation', metric: 'calls', window: 'day', limit: 1000 + round++ } }),
              ),
            },
            { id: 'keepAwake.watch', change: Effect.asVoid(Effect.forkScoped(call(work.id, {}))) },
            { id: 'participants.watch', input: { ids: ['local'] }, change: Effect.suspend(() => call('participants.set', { displayName: `Ada ${next()}` })) },
            { id: 'backlog.watch', change: Effect.suspend(() => call('backlog.create', { title: `Item ${next()}` })) },
            { id: 'watchtower.watch', change: call('watchtower.scan', {}) },
            { id: 'agents.mail.watch', change: Effect.suspend(() => call('agents.send', { to: 'human:local', body: next() })) },
            { id: 'installation.watch', change: Effect.andThen(checkout.edit, call('installation.dropLocalChanges', { confirm: true })) },
            {
              id: 'triggers.watch',
              change: Effect.suspend(() =>
                call('triggers.create', {
                  name: `Trigger ${next()}`,
                  enabled: false,
                  source: { type: 'timer', config: { after: '1h' } },
                  action: { _tag: 'Invoke', operation: 'threads.list', input: {} },
                }),
              ),
            },
            {
              id: 'annotations.watch',
              input: { threadId: thread },
              change: Effect.suspend(() => call('annotations.add', { threadId: thread, text: `Quoted ${next()}`, attachments: [] })),
            },
          ]
          const opened = yield* Effect.forEach(watches, watch =>
            Effect.gen(function* () {
              const said = yield* Queue.unbounded<void>()
              yield* Effect.forkScoped(Stream.runForEach(kernel.streamEncoded(watch.id, watch.input ?? {}), () => Queue.offer(said, undefined)))

              return { ...watch, said }
            }),
          )
          /** The watches that stay silent though their change is made again and again. */
          const silent = Effect.gen(function* () {
            // What a watch says on its own, once opened or restarted, is no answer to a change.
            yield* Effect.forEach(
              opened,
              ({ said }) => Effect.repeat(Effect.option(Effect.timeout(Queue.take(said), '300 millis')), { until: Option.isNone }),
              {
                concurrency: 'unbounded',
              },
            )
            const answers = yield* Effect.forEach(opened, ({ id, said, change }) =>
              Effect.raceFirst(
                Effect.as(Queue.take(said), true),
                Effect.andThen(Effect.repeat(change, Schedule.spaced('500 millis')), Effect.succeed(false)),
              ).pipe(
                Effect.timeoutOption('3 seconds'),
                Effect.map(heard => (Option.isSome(heard) ? [] : [id])),
                Effect.scoped,
              ),
            )

            return answers.flat()
          })

          assert.deepStrictEqual(yield* silent, [], 'before the swap every watch tells of its change')
          yield* kernel.refresh()
          assert.deepStrictEqual(yield* silent, [], 'silent after the plugins were replaced')
        }).pipe(Effect.scoped)
        yield* session({
          home: dirs.home,
          env: { HOME: dirs.home, PATH: globalThis.process?.env['PATH'] ?? '' },
          profile: { project: dirs.project, pluginLoad: 'off', onlyBuiltins: plugins, plugins: [worker] },
          use,
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots twelve plugins twice, and a silent watch is given 3 s: all eleven silent still ends with their names.
    60_000,
  )
})
