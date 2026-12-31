// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { Subscription } from '@effect/ui'
import { assert, describe, it } from '@effect/vitest'
import type { Process } from '@notrecode/processes/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { processesStart } from '@notrecode/processes/contracts'
import { KernelClient } from '@notrecode/web-plugin/client'
import { FocusedThread, focusedThread } from '@notrecode/web-plugin/focused-thread'
import { Effect, Layer, Stream } from 'effect'
import { LoadLogs, ProcessesMessage, ProcessesNoDeps, Restart, Start, Stop } from '@notrecode/processes/ui/processes'

/**
 * The Processes panel (`plans/work/ui-parity.md` §4.3): every process `processes.list` records, Start/Stop/Restart
 * (`processes.start`, `processes.stop`, `processes.restart`), and the log `processes.logs` returns, refreshed by a
 * Subscription that polls while a log pane is open. Nothing here starts or stops anything without a click, and the
 * panel makes no claim about the list until it has read one (`plans/work/ui-parity.md` §4.3).
 */

const process = (name: string, over: Partial<Process> = {}): Process => ({
  name,
  command: `vite --port 5173`,
  cwd: '/p/notrecode',
  thread: null,
  env: {},
  ports: {},
  restart: { policy: 'never', maxRestarts: 3 },
  status: 'running',
  pid: 4242,
  exitCode: null,
  restarts: 0,
  startedAt: 1_700_000_000_000,
  updatedAt: 1_700_000_100_000,
  log: `/p/home/processes/${name}.log`,
  note: null,
  terminal: false,
  ...over,
})

const logs = (name: string, text: string) => ({ name, text, cursor: text.length, truncated: false })

const button = (name: string) => HtmlLocator.role('button', { name })

const inProcess = (name: string, locator: Parameters<typeof Locator.inside>[1]) => Locator.inside(Locator.attr('data-process', name), locator)

/** One Details row: its label and the value beside it, matched by the value's own text. */
const detail = (label: string, value: string) => Locator.inside(Locator.attr('data-process-detail', label), Locator.text(value))

/** The list's live read: `asked` counts the person's own actions, each of which reads at once. */
const listKey = (asked = 0) => Subscription.keyOf('processes', asked)

const loaded = (rows: ReadonlyArray<Process>) => ProcessesMessage.Loaded({ rows: [...rows] })

describe('Processes on Effect UI', () => {
  it.effect('scene: the first read is a skeleton, and only a loaded empty list says there is none', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProcessesNoDeps, {})
      // Before `processes.list` answers the panel knows nothing: a placeholder, and no sentence pretending it read.
      s.expect(Locator.attr('data-processes-loading', 'true'))
        .toExist()
        .expect(Locator.text('No process started from here yet'))
        .toBeAbsent()
        .subscription(listKey(), loaded([]))
        .expect(Locator.attr('data-processes-loading', 'true'))
        .toBeAbsent()
        // One line, once: the Start form below is the one action it points at.
        .expect(Locator.attr('id', 'processes-empty'))
        .toHaveText(/^No process started from here yet\s*Start one below\.$/u)
    }),
  )

  it.effect('scene: a failed read shows why as an alert, and no empty state claims there is none', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProcessesNoDeps, {})
      s.subscription(listKey(), ProcessesMessage.Failed({ message: 'OperationDenied: processes.list is not exposed by this server — add it to server.expose' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('OperationDenied: processes.list is not exposed by this server — add it to server.expose')
        .expect(Locator.text('No process started from here yet'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a row names its status, command and pid, and Stop stops that process', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProcessesNoDeps, {})
      s.subscription(listKey(), loaded([process('dev')]))
        // The row's whole head: the name, and one status the eye can read without parsing a line of facts.
        .expect(inProcess('dev', Locator.attr('data-status', 'running')))
        .toHaveText('running')
        .expect(inProcess('dev', Locator.text('dev')))
        .toExist()
        // The command and the pid it names are folded into Details, one press away.
        .expect(inProcess('dev', detail('Command', 'vite --port 5173')))
        .toExist()
        .expect(inProcess('dev', detail('PID', '4242')))
        .toExist()
        .click(inProcess('dev', button('Stop')))
        .expectExact(Stop.make({ name: 'dev' }))
        .resolve(Stop, ProcessesMessage.Stopped({ name: 'dev' }))
        .expect(Locator.text('Stopped dev.'))
        .toExist()
        .subscription(listKey(1), loaded([process('dev', { status: 'stopped', pid: null, exitCode: 0 })]))
        .expect(inProcess('dev', Locator.attr('data-status', 'stopped')))
        .toHaveText('stopped')
    }),
  )

  it.effect('scene: pid, command, directory, log path and policy sit in one Details, not in the row', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProcessesNoDeps, {})
      s.subscription(listKey(), loaded([process('dev', { command: 'pnpm exec vite --port 5173 --strictPort', cwd: '/p/notrecode/apps/web' })]))
        .expect(inProcess('dev', Locator.attr('data-process-details', 'true')))
        .toExist()
        .expect(inProcess('dev', Locator.text('Details')))
        .toExist()
        .expect(inProcess('dev', detail('PID', '4242')))
        .toExist()
        .expect(inProcess('dev', detail('Command', 'pnpm exec vite --port 5173 --strictPort')))
        .toExist()
        .expect(inProcess('dev', detail('Folder', '/p/notrecode/apps/web')))
        .toExist()
        .expect(inProcess('dev', detail('Log', '/p/home/processes/dev.log')))
        .toExist()
        .expect(inProcess('dev', detail('Restart', 'No restart')))
        .toExist()
    }),
  )

  it.effect('scene: Details leave out a folder and a log path the row does not carry', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProcessesNoDeps, {})
      s.subscription(listKey(), loaded([process('dev', { command: '[redacted:arguments]', cwd: '', log: '' })]))
        .expect(inProcess('dev', detail('Command', '[redacted:arguments]')))
        .toExist()
        .expect(inProcess('dev', Locator.attr('data-process-detail', 'Folder')))
        .toBeAbsent()
        .expect(inProcess('dev', Locator.attr('data-process-detail', 'Log')))
        .toBeAbsent()
    }),
  )

  it.effect('scene: Restart restarts the same process and the list is read again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProcessesNoDeps, {})
      s.subscription(listKey(), loaded([process('dev', { status: 'failed', pid: null, exitCode: 1 })]))
        .click(inProcess('dev', button('Restart')))
        .expectExact(Restart.make({ name: 'dev' }))
        .resolve(Restart, ProcessesMessage.Restarted({ name: 'dev' }))
        .expect(Locator.text('Restarted dev.'))
        .toExist()
        .subscription(listKey(1), loaded([process('dev')]))
    }),
  )

  it.effect('scene: Logs reads the tail, and the pane polls while it is open', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProcessesNoDeps, {})
      s.subscription(listKey(), loaded([process('dev')]))
        .click(inProcess('dev', button('Logs')))
        .expectExact(LoadLogs.make({ name: 'dev' }))
        .resolve(LoadLogs, ProcessesMessage.LoadedLogs(logs('dev', 'VITE v8 ready in 240 ms')))
        .expect(Locator.attr('data-logs', 'dev'))
        .toHaveText('VITE v8 ready in 240 ms')
        // A Subscription, not a timer in the view: the pane refreshes while it is open, and stops when it closes.
        .subscription('logs:"dev"', ProcessesMessage.LoadedLogs(logs('dev', 'VITE v8 ready in 240 ms, page reload')))
        .expect(Locator.attr('data-logs', 'dev'))
        .toHaveText('VITE v8 ready in 240 ms, page reload')
        .click(Locator.attr('data-action', 'close-logs'))
        .expect(Locator.attr('data-logs', 'dev'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: Start needs a name and a command, then starts exactly that', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProcessesNoDeps, {})
      s.subscription(listKey(), loaded([]))
        .expect(button('Start'))
        .toBeDisabled()
        .type(HtmlLocator.label('Name'), 'watcher')
        .type(HtmlLocator.label('Command'), 'pnpm run watch')
        .click(button('Start'))
        .expectExact(Start.make({ name: 'watcher', command: 'pnpm run watch' }))
        .resolve(Start, ProcessesMessage.Started({ name: 'watcher' }))
        .expect(Locator.text('Started watcher.'))
        .toExist()
        .subscription(listKey(1), loaded([process('watcher', { command: 'pnpm run watch' })]))
    }),
  )

  it.effect('Start names the thread the page acts on, and none while there is none', () =>
    Effect.gen(function* () {
      const asked: Array<typeof processesStart.input.Type> = []
      const kernel = yield* makeKernel(
        [
          definePlugin({
            id: 'fixture-start',
            version: '1.0.0',
            operations: [processesStart],
            setup: Effect.succeed([
              contribute(processesStart).impl({
                name: 'fixture-start',
                run: input =>
                  Effect.sync(() => {
                    asked.push(input)

                    return process(input.name)
                  }),
              }),
            ]),
          }),
        ],
        {},
      )
      const client = KernelClient.of({
        participant: { id: 'local', kind: 'human' },
        invoke: (operation, input) => kernel.invoke(operation, input),
        invokeById: (operation, input) => kernel.invokeEncoded(operation, input),
        stream: (operation, input) => kernel.stream(operation, input),
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      const startOn = (thread: string) =>
        Effect.gen(function* () {
          const start = yield* Start

          // SAFETY: Start reads only the client and the focused thread; the page framework services its type names are never touched.
          return yield* start({ name: 'dev', command: 'pnpm dev' }) as Effect.Effect<typeof ProcessesMessage.Type>
        }).pipe(
          Effect.provide(
            Start.layer.pipe(Layer.provide([Layer.succeed(KernelClient, client), Layer.succeed(FocusedThread, { ...focusedThread, current: () => thread })])),
          ),
        )
      assert.deepStrictEqual(yield* startOn('thr_a'), ProcessesMessage.Started({ name: 'dev' }))
      yield* startOn('')
      assert.deepStrictEqual(asked, [
        { name: 'dev', command: 'pnpm dev', thread: 'thr_a' },
        { name: 'dev', command: 'pnpm dev' },
      ])
    }).pipe(Effect.scoped),
  )

  it.effect('scene: a terminal is named Terminal and by the thread that opened it, never by its terminal:<uuid> key', () =>
    Effect.gen(function* () {
      const name = 'terminal:0c8cd44f-c9f8-46d7-a17b-6a8fa95cd830:p228'
      const s = yield* HtmlScene.make(ProcessesNoDeps, {})
      s.subscription(
        listKey(),
        ProcessesMessage.Loaded({
          rows: [process(name, { terminal: true, thread: '0c8cd44f-c9f8-46d7-a17b-6a8fa95cd830', command: '/bin/zsh -l' }), process('dev', { thread: null })],
          titles: [{ id: '0c8cd44f-c9f8-46d7-a17b-6a8fa95cd830', title: 'Fix the flaky login test' }],
        }),
      )
        .expect(inProcess(name, Locator.attr('data-process-title')))
        .toHaveText('Terminal p228')
        .expect(inProcess(name, Locator.attr('data-process-owner')))
        .toHaveText('Fix the flaky login test')
        .expect(inProcess('dev', Locator.attr('data-process-title')))
        .toHaveText('dev')
    }),
  )

  it.effect('scene: finished processes fold into one closed group under the running ones, each with why it ended', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProcessesNoDeps, {})
      s.subscription(
        listKey(),
        loaded([
          process('dev', { ports: { http: 5173 }, restarts: 2 }),
          process('lint', { status: 'failed', pid: null, exitCode: 1, note: 'Exited with code 1.' }),
          process('build', { status: 'exited', pid: null, exitCode: 0, note: 'Exited with code 0.' }),
        ]),
      )
        .expect(Locator.attr('data-processes-finished'))
        .toHaveText(/^2 finished/u)
        .expect(Locator.attr('data-processes-finished'))
        .toHaveAttribute('open', false)
        .expect(inProcess('lint', Locator.attr('data-process-note')))
        .toHaveText('Exited with code 1.')
        // A running process carries its port as a link and says how often it was restarted.
        .expect(inProcess('dev', Locator.attr('data-process-port', '5173')))
        .toHaveAttribute('href', 'http://localhost:5173')
        .expect(inProcess('dev', Locator.attr('data-process-restarts')))
        .toHaveText('2 restarts')
    }),
  )

  it.effect('story: Logs on a failed process is the recovery, and reading its output changes nothing about it', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProcessesNoDeps, {})
      const failed = process('dev', { status: 'failed', pid: null, exitCode: 1, note: 'Exited with code 1.' })
      s.subscription(listKey(), loaded([failed]))
      s.send(ProcessesMessage.ClickedLogs({ name: 'dev' })).resolve(LoadLogs, ProcessesMessage.LoadedLogs(logs('dev', 'Error: port 5173 already in use')))
      // A read, not a write: the record it read is exactly the record the view still holds.
      assert.deepStrictEqual(s.model.rows, [failed])
      assert.strictEqual(s.model.logsOf, 'dev')
      assert.strictEqual(s.model.logs, 'Error: port 5173 already in use')
      assert.strictEqual(s.model.busy, false)
      assert.strictEqual(s.model.error, '')
    }),
  )

  it.effect('story: a refused action keeps the rows and says why', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProcessesNoDeps, {})
      s.subscription(listKey(), loaded([process('dev')]))
      s.send(ProcessesMessage.ClickedStop({ name: 'dev' })).resolve(
        Stop,
        ProcessesMessage.Failed({ message: 'SupervisorUnavailable: no supervisor — start one from a terminal' }),
      )
      // A failed write keeps every row it read and leaves the reason on the Model: the view draws it as its alert.
      assert.strictEqual(s.model.rows.length, 1)
      assert.strictEqual(s.model.error, 'SupervisorUnavailable: no supervisor — start one from a terminal')
      assert.strictEqual(s.model.busy, false)
    }),
  )

  it.effect('scene: a process that changed without a click is read again, and a list keeps the reason an action was refused', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProcessesNoDeps, {})
      s.subscription(listKey(), loaded([]))
        // A machine that answered late, a process that exited: `processes.watch` tells, the panel reads.
        .subscription(listKey(), loaded([process('dev', { worker: 'box' })]))
        .expect(inProcess('dev', Locator.attr('data-status', 'running')))
        .toExist()
        .click(inProcess('dev', button('Restart')))
        .keepPending(Restart)
        .subscription(listKey(), loaded([process('dev', { status: 'stopped', pid: null })]))
        .expect(Locator.attr('id', 'processes-panel'))
        .toHaveAttribute('aria-busy', 'true')
        .resolve(Restart, ProcessesMessage.Failed({ message: 'the command was not found' }))
        .subscription(listKey(), loaded([process('dev', { status: 'failed', pid: null })]))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('the command was not found')
        // The list's own failure goes away with the next list.
        .subscription(listKey(), ProcessesMessage.Failed({ message: 'no answer', list: true }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('no answer')
        .subscription(listKey(), loaded([process('dev')]))
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
    }),
  )
})
