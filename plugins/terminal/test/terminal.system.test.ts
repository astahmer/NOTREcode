import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ParsedCommand } from '@notrecode/host'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { processesList, processesLogs, processesShutdown } from '@notrecode/processes/contracts'
import { processesPlugin, processesSupervisorPlugin } from '@notrecode/processes'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { ConfigProvider, Deferred, Effect, Fiber, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { terminalClose, terminalFollow, terminalInput, terminalList, terminalOpen, terminalRun } from '../src/contracts.ts'
import { inputPieces } from '../src/run-in-terminal.ts'
import { terminalPlugin, type TerminalOptions } from '../src/plugin.ts'
import { runCodeBlock } from '../src/ui-metadata.ts'

/** Reads a follow until its output holds `needle`: the shell's own echo is the signal, never a timer. */
const outputUntil = (stream: Stream.Stream<{ readonly _tag: string; readonly text?: string }, unknown>, needle: string) =>
  stream.pipe(
    Stream.scan(
      () => '',
      (seen, event) => seen + (event._tag === 'Output' ? (event.text ?? '') : ''),
    ),
    Stream.takeUntil(seen => seen.includes(needle)),
    Stream.runLast,
  )

/** The shared scratch home, a real kernel and its shutdown around the newer Run in terminal cases. */
const withTerminalRun = (
  options: TerminalOptions | ((root: string) => TerminalOptions),
  body: (tools: {
    readonly kernel: KernelShape
    readonly fs: FileSystem.FileSystem
    readonly path: Path.Path
    readonly root: string
  }) => Effect.Effect<void, unknown>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-home-' })
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-root-' }))
    const chosen = typeof options === 'function' ? options(root) : options
    const kernel = yield* makeKernel([
      processesPlugin({ home }),
      processesSupervisorPlugin({ home }),
      terminalPlugin({ followPollMs: 10, shell: 'exec bash --noprofile --norc -i', ...chosen }),
    ]).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: root }))))
    yield* Effect.ensuring(body({ kernel, fs, path, root }), kernel.invoke(processesShutdown, { confirm: true }).pipe(Effect.ignore))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('terminal on a real supervisor', () => {
  it.live(
    'opens a shell for a panel key, types into it, follows its screen, finds it again by key and closes it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-home-' })
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-cwd-' })
        const kernel = yield* makeKernel([processesPlugin({ home }), processesSupervisorPlugin({ home }), terminalPlugin({ followPollMs: 10 })])
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const opened = yield* kernel.invoke(terminalOpen, { key: 'p7', cwd, size: { cols: 90, rows: 20 } })
            assert.strictEqual(opened.name, 'terminal:here:p7')
            assert.strictEqual(opened.status, 'running')
            yield* kernel.invoke(terminalInput, { name: opened.name, data: 'echo "hello $((6*7))"\r' })
            const seen = yield* outputUntil(kernel.stream(terminalFollow, { name: opened.name }), 'hello 42')
            assert.include(String(seen), 'hello 42')

            // A reload opens the same key again: the running shell comes back, not a second one.
            const again = yield* kernel.invoke(terminalOpen, { key: 'p7', cwd, size: { cols: 90, rows: 20 } })
            assert.strictEqual(again.pid, opened.pid)
            assert.deepStrictEqual(
              (yield* kernel.invoke(terminalList, {})).map(terminal => terminal.name),
              ['terminal:here:p7'],
            )
            // It is a process like any other.
            assert.isTrue((yield* kernel.invoke(processesList, {})).some(record => record.name === opened.name && record.terminal))

            const closed = yield* kernel.invoke(terminalClose, { name: opened.name })
            assert.strictEqual(closed.status, 'stopped')
            const ended = yield* kernel.stream(terminalFollow, { name: opened.name, from: 0 }).pipe(
              Stream.filter(event => event._tag === 'Ended'),
              Stream.runHead,
            )
            assert.strictEqual(ended._tag === 'Some' && ended.value._tag === 'Ended' ? ended.value.status : '', 'stopped')
          }),
          kernel.invoke(processesShutdown, { confirm: true }).pipe(Effect.ignore),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  // A setup step's Run: the command is the terminal's own process, so its end and its exit code are the answer. Nothing
  // reads a prompt or an echo.
  it.live(
    'runs a command as its own process, and ends with its exit code: at once, after two seconds, or stopped by the person',
    () =>
      withTerminalRun({}, ({ kernel, fs, path, root }) =>
        Effect.gen(function* () {
          const size = { cols: 80, rows: 24 }
          const endOf = (name: string) =>
            kernel.stream(terminalFollow, { name }).pipe(
              Stream.filter(event => event._tag === 'Ended'),
              Stream.runHead,
              Effect.map(event =>
                event._tag === 'Some' && event.value._tag === 'Ended' ? { status: event.value.status, exitCode: event.value.exitCode } : null,
              ),
            )

          const failed = yield* kernel.invoke(terminalOpen, { key: 'fails', cwd: root, size, command: "echo 'no such package'; exit 3" })
          assert.deepStrictEqual(yield* endOf(failed.name), { status: 'failed', exitCode: 3 })
          // Over before anyone looked: its output is still there to read.
          assert.include((yield* kernel.invoke(processesLogs, { name: failed.name, tail: 20 })).text, 'no such package')

          const marker = path.join(root, "it's done")
          const slow = yield* kernel.invoke(terminalOpen, { key: 'slow', cwd: root, size, command: `sleep 2; touch "${marker}"` })
          assert.deepStrictEqual(yield* endOf(slow.name), { status: 'exited', exitCode: 0 })
          assert.isTrue(yield* fs.exists(marker), 'the end came after the command’s last act')

          const stopped = yield* kernel.invoke(terminalOpen, { key: 'stopped', cwd: root, size, command: 'echo ready; exec sleep 600' })
          yield* outputUntil(kernel.stream(terminalFollow, { name: stopped.name }), 'ready')
          yield* kernel.invoke(terminalInput, { name: stopped.name, data: '\u0003' })
          // Ctrl+C is not a success: a signal leaves no exit code.
          assert.deepStrictEqual(yield* endOf(stopped.name), { status: 'lost', exitCode: null })

          const closed = yield* kernel.invoke(terminalOpen, { key: 'closed', cwd: root, size, command: 'exec sleep 600' })
          yield* kernel.invoke(terminalClose, { name: closed.name })
          assert.deepStrictEqual(yield* endOf(closed.name), { status: 'stopped', exitCode: null })
        }),
      ),
    30_000,
  )

  it.live(
    'opens in the person’s home when the installation has no project for the thread',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-home-' })
        const personHome = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-person-' }))
        // What the workspace plugin answers on an installation without a project: a defect, `workspace.root` has no typed error.
        const noProject = definePlugin({
          id: 'no-project',
          version: '0.0.0',
          operations: [workspaceRoot],
          setup: Effect.succeed([
            contribute(workspaceRoot).impl({ name: 'missing', strength: 'default', run: () => Effect.die(new Error('no workspace for this thread')) }),
          ]),
        })
        const kernel = yield* makeKernel([noProject, processesPlugin({ home }), processesSupervisorPlugin({ home }), terminalPlugin()]).pipe(
          Effect.provide(ConfigProvider.layerAdd(ConfigProvider.fromUnknown({ HOME: personHome }), { asPrimary: true })),
        )
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const opened = yield* kernel.invoke(terminalOpen, { key: 'p1', size: { cols: 80, rows: 24 } })
            assert.strictEqual(opened.cwd, personHome)
            yield* kernel.invoke(terminalClose, { name: opened.name })
          }),
          kernel.invoke(processesShutdown, { confirm: true }).pipe(Effect.ignore),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  // Run in terminal (owner, 2026-12-24). A bash without rc files: its prompt and its line editor are the same everywhere.
  it.live(
    'runs code in the first open terminal at its prompt, and in a new one when each runs something',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-home-' })
        // No project resolves here, so a thread's terminals start in the person's home: this folder.
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-root-' }))
        yield* fs.makeDirectory(path.join(root, "it's an app"))
        const plugins = [
          processesPlugin({ home }),
          processesSupervisorPlugin({ home }),
          terminalPlugin({ followPollMs: 10, shell: 'exec bash --noprofile --norc -i' }),
        ]
        const kernel = yield* makeKernel(plugins).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: root }))))
        const size = { cols: 200, rows: 20 }
        const screen = (name: string, needle: string) => outputUntil(kernel.stream(terminalFollow, { name }), needle)
        const run = (text: string, open: ReadonlyArray<string>, folder?: string) =>
          kernel.invoke(terminalRun, { thread: 't1', text, open, ...(folder === undefined ? {} : { folder }) })
        yield* Effect.ensuring(
          Effect.gen(function* () {
            // Pressed while the shell still starts: it is waited for, not taken for busy.
            const a = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'a', size })
            assert.strictEqual((yield* run('echo "first $((6*7))"', ['a'])).name, a.name)
            yield* screen(a.name, 'first 42')

            // A half-typed line and an open quote are dropped, never joined to the code.
            yield* kernel.invoke(terminalInput, { name: a.name, data: 'echo "half\rtyped' })
            yield* screen(a.name, 'typed')
            assert.strictEqual((yield* run('echo "second $((6*8))"\necho "third $((6*9))"', ['a'])).key, 'a')
            assert.include(String(yield* screen(a.name, 'third 54')), 'second 48')

            // A script runs in its own folder, wherever the terminal is by now.
            yield* kernel.invoke(terminalInput, { name: a.name, data: 'cd / && echo "moved $((6*3))"\r' })
            yield* screen(a.name, 'moved 18')
            assert.strictEqual((yield* run('echo "in $PWD."', ['a'], "it's an app")).key, 'a')
            yield* screen(a.name, `in ${root}/it's an app.`)

            // Two presses at once never share a prompt: `cat` holds the terminal it went to.
            const both = yield* Effect.all([run('cat', ['a']), run('cat', ['a'])], { concurrency: 2 })
            assert.strictEqual(both.filter(each => each.key === 'a').length, 1)
            const other = both.find(each => each.key !== 'a')?.key ?? ''

            // Both run `cat` now: a new terminal. With a free one further down the list, that one.
            const fresh = yield* run('echo "fourth $((6*10))"', ['a', other])
            assert.notInclude(['a', other], fresh.key)
            assert.strictEqual(fresh.cwd, root)
            yield* screen(fresh.name, 'fourth 60')
            assert.strictEqual((yield* run('read answer', ['a', other, fresh.key])).key, fresh.key)
            // `read` is the shell's own: no process holds the foreground, and still it is not at its prompt.
            const last = yield* run('echo "fifth $((6*11))"', [fresh.key, 'gone'])
            assert.notStrictEqual(last.key, fresh.key)
            yield* screen(last.name, 'fifth 66')
            assert.notInclude(String(yield* screen(a.name, 'cat')), 'fourth', 'a busy terminal was never typed into')
          }),
          kernel.invoke(processesShutdown, { confirm: true }).pipe(Effect.ignore),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Five shells start and stop on a real supervisor.
    60_000,
  )

  it.live(
    'Run in terminal waits for a terminal whose code is still on its way',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-home-' })
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-root-' }))
        const kernel = yield* makeKernel([
          processesPlugin({ home }),
          processesSupervisorPlugin({ home }),
          terminalPlugin({ followPollMs: 10, shell: 'exec bash --noprofile --norc -i' }),
        ]).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: root }))))
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const first = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "first $((6*7))"', open: [] })
            const second = yield* kernel.invoke(terminalRun, {
              thread: 't1',
              text: 'echo "second $((6*8))"',
              open: [first.key],
            })
            assert.strictEqual(second.key, first.key)
            const seen = yield* outputUntil(kernel.stream(terminalFollow, { name: first.name }), 'second 48')
            assert.include(String(seen), 'first 42')
          }),
          kernel.invoke(processesShutdown, { confirm: true }).pipe(Effect.ignore),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'Run in terminal keeps one lock per thread while another thread waits for a taken terminal',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-home-' })
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-root-' }))
        const fast = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-fast-' }))
        // t1's shells start here, where the marker file makes them wait for the gate; t2's start in `fast`, without it.
        yield* fs.writeFileString(path.join(root, 'wait-for-gate'), '')
        const kernel = yield* makeKernel([
          processesPlugin({ home }),
          processesSupervisorPlugin({ home }),
          terminalPlugin({
            followPollMs: 10,
            startupMs: 30_000,
            shell: `[ -f ./wait-for-gate ] && while [ ! -f ./gate ]; do sleep 0.05; done; exec bash --noprofile --norc -i`,
          }),
        ]).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: root }))))
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const size = { cols: 200, rows: 20 }
            const idle = yield* kernel.invoke(terminalOpen, { thread: 't2', key: 'idle', cwd: fast, size })
            yield* kernel.invoke(terminalRun, { thread: 't2', text: 'echo "t2ready $((6*7))"', open: ['idle'] })
            yield* outputUntil(kernel.stream(terminalFollow, { name: idle.name }), 't2ready 42')
            const first = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'cat', open: [] })
            const order: Array<string> = []
            const t1Answered = yield* Deferred.make<void>()
            const t1Started = yield* Deferred.make<void>()
            const t1 = yield* Effect.forkScoped(
              Deferred.succeed(t1Started, undefined).pipe(
                Effect.andThen(kernel.invoke(terminalRun, { thread: 't1', text: 'echo "t1 $((6*8))"', open: [first.key] })),
                Effect.tap(() => Effect.sync(() => order.push('t1'))),
                Effect.tap(() => Deferred.succeed(t1Answered, undefined)),
              ),
            )
            yield* Deferred.await(t1Started)
            yield* Effect.yieldNow
            const t2Done = yield* kernel
              .invoke(terminalRun, { thread: 't2', text: 'echo "t2 $((6*9))"', open: ['idle'] })
              .pipe(Effect.tap(() => Effect.sync(() => order.push('t2'))))
            assert.isFalse(yield* Deferred.isDone(t1Answered))
            yield* fs.writeFileString(path.join(root, 'gate'), '')
            const t1Done = yield* Fiber.join(t1)
            assert.deepStrictEqual(order, ['t2', 't1'])
            assert.notStrictEqual(t1Done.key, first.key)
            assert.strictEqual(t2Done.key, 'idle')
            yield* outputUntil(kernel.stream(terminalFollow, { name: t1Done.name }), 't1 48')
          }),
          kernel.invoke(processesShutdown, { confirm: true }).pipe(Effect.ignore),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // startupMs is 30 s so no deadline ends the gate wait; this limit sits above it.
    60_000,
  )

  it.live(
    'Run in terminal leaves a reused terminal whose Ctrl+C wait failed and opens a new one',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-home-' })
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-root-' }))
        const kernel = yield* makeKernel([
          processesPlugin({ home }),
          processesSupervisorPlugin({ home }),
          terminalPlugin({ followPollMs: 10, startupMs: 3_000, shell: 'exec bash --noprofile --norc -i' }),
        ]).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: root }))))
        const cursorOf = (name: string) => Effect.map(kernel.invoke(processesLogs, { name, tail: 1 }), logs => logs.cursor)
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const size = { cols: 200, rows: 20 }
            const a = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'a', size })
            let at = yield* cursorOf(a.name)
            yield* kernel.invoke(terminalInput, { name: a.name, data: `PS1="P$(printf '>') "\r` })
            yield* outputUntil(kernel.stream(terminalFollow, { name: a.name, from: at }), 'P> ')
            at = yield* cursorOf(a.name)
            yield* kernel.invoke(terminalInput, {
              name: a.name,
              data: `set +m; trap 'sleep 60' INT; echo "armed $((6*7))"\r`,
            })
            yield* outputUntil(kernel.stream(terminalFollow, { name: a.name, from: at }), 'P> ')
            const second = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "new $((6*8))"', open: ['a'] })
            assert.notStrictEqual(second.key, 'a')
            const seen = yield* outputUntil(kernel.stream(terminalFollow, { name: second.name }), 'new 48')
            assert.include(String(seen), 'new 48')
            // Closing the terminal ends its trap's `sleep 60` too.
            const closed = yield* kernel.invoke(terminalClose, { name: a.name })
            assert.strictEqual(closed.status, 'stopped')
            const ended = yield* kernel.stream(terminalFollow, { name: a.name }).pipe(
              Stream.filter(event => event._tag === 'Ended'),
              Stream.runHead,
            )
            assert.strictEqual(ended._tag === 'Some' && ended.value._tag === 'Ended' ? ended.value.status : '', 'stopped')
          }),
          kernel.invoke(processesShutdown, { confirm: true }).pipe(Effect.ignore),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'Run in terminal accepts a silent Ctrl+C from a fish at its prompt',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-home-' })
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-root-' }))
        const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-fish-' })
        const fish = path.join(bin, 'fish')
        // bash under the name fish: fish is not installed here, and only the name plus its prompt modes are read.
        yield* fs.symlink('/bin/bash', fish)
        const kernel = yield* makeKernel([
          processesPlugin({ home }),
          processesSupervisorPlugin({ home }),
          terminalPlugin({ followPollMs: 10, startupMs: 60_000, shell: `exec '${fish}' --noprofile --norc -i` }),
        ]).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: root }))))
        const cursorOf = (name: string) => Effect.map(kernel.invoke(processesLogs, { name, tail: 1 }), logs => logs.cursor)
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const size = { cols: 200, rows: 20 }
            const a = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'a', size })
            assert.notStrictEqual(a.pid, null)
            const at = yield* cursorOf(a.name)
            // Silent Ctrl+C: no signal and readline stays silent, so the log does not grow at all.
            yield* kernel.invoke(terminalInput, {
              name: a.name,
              data: `stty intr ""; bind 'set bell-style none'; PS1="P$(printf '>') "; echo "ready $((6*7))"\r`,
            })
            yield* outputUntil(kernel.stream(terminalFollow, { name: a.name, from: at }), 'P> ')
            const comm = yield* spawner.string(ParsedCommand.make('ps', ['-p', String(a.pid), '-o', 'comm=']))
            assert.match(comm.trim(), /(?:^|\/)fish$/u)
            const second = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "quiet $((6*7))"', open: ['a'] })
            assert.strictEqual(second.key, 'a')
            const seen = yield* outputUntil(kernel.stream(terminalFollow, { name: a.name }), 'quiet 42')
            assert.include(String(seen), 'quiet 42')
          }),
          kernel.invoke(processesShutdown, { confirm: true }).pipe(Effect.ignore),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'Run in terminal requires another shell to print something after Ctrl+C',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-home-' })
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-root-' }))
        const kernel = yield* makeKernel([
          processesPlugin({ home }),
          processesSupervisorPlugin({ home }),
          terminalPlugin({ followPollMs: 10, startupMs: 600, shell: 'exec bash --noprofile --norc -i' }),
        ]).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: root }))))
        const cursorOf = (name: string) => Effect.map(kernel.invoke(processesLogs, { name, tail: 1 }), logs => logs.cursor)
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const size = { cols: 200, rows: 20 }
            const a = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'a', size })
            const at = yield* cursorOf(a.name)
            yield* kernel.invoke(terminalInput, {
              name: a.name,
              data: `stty intr ""; bind 'set bell-style none'; PS1="P$(printf '>') "; echo "ready $((6*7))"\r`,
            })
            yield* outputUntil(kernel.stream(terminalFollow, { name: a.name, from: at }), 'P> ')
            const second = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "fresh $((6*8))"', open: ['a'] })
            assert.notStrictEqual(second.key, 'a')
            const seen = yield* outputUntil(kernel.stream(terminalFollow, { name: second.name }), 'fresh 48')
            assert.include(String(seen), 'fresh 48')
          }),
          kernel.invoke(processesShutdown, { confirm: true }).pipe(Effect.ignore),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'Run in terminal types into an idle shell whose background job never stops printing',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-home-' })
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-root-' }))
        const kernel = yield* makeKernel([
          processesPlugin({ home }),
          processesSupervisorPlugin({ home }),
          terminalPlugin({ followPollMs: 10, startupMs: 600, shell: 'exec bash --noprofile --norc -i' }),
        ]).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: root }))))
        const cursorOf = (name: string) => Effect.map(kernel.invoke(processesLogs, { name, tail: 1 }), logs => logs.cursor)
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const size = { cols: 200, rows: 20 }
            const a = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'a', size })
            const at = yield* cursorOf(a.name)
            yield* kernel.invoke(terminalInput, {
              name: a.name,
              data: `while [ ! -f ./stop ]; do printf .; done & PS1="P$(printf '>') "; echo "loop $((6*7))"\r`,
            })
            yield* outputUntil(kernel.stream(terminalFollow, { name: a.name, from: at }), 'P> ')
            const before = yield* cursorOf(a.name)
            const result = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "typed $((6*8))"', open: ['a'] })
            assert.strictEqual(result.key, 'a')
            const seen = yield* outputUntil(kernel.stream(terminalFollow, { name: a.name, from: before }), 'typed 48')
            assert.include(String(seen), 'typed 48')
            // End the printing job in the test, then the terminal.
            const beforeClose = yield* cursorOf(a.name)
            yield* fs.writeFileString(path.join(root, 'stop'), '')
            yield* kernel.invoke(terminalInput, { name: a.name, data: 'echo "ended $((6*9))"\r' })
            yield* outputUntil(kernel.stream(terminalFollow, { name: a.name, from: beforeClose }), 'ended 54')
            const closed = yield* kernel.invoke(terminalClose, { name: a.name })
            assert.strictEqual(closed.status, 'stopped')
            const ended = yield* kernel.stream(terminalFollow, { name: a.name }).pipe(
              Stream.filter(event => event._tag === 'Ended'),
              Stream.runHead,
            )
            assert.strictEqual(ended._tag === 'Some' && ended.value._tag === 'Ended' ? ended.value.status : '', 'stopped')
          }),
          kernel.invoke(processesShutdown, { confirm: true }).pipe(Effect.ignore),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'Run in terminal resolves an absolute folder as it is',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-home-' })
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-root-' }))
        const folder = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-absolute-' }))
        const kernel = yield* makeKernel([
          processesPlugin({ home }),
          processesSupervisorPlugin({ home }),
          terminalPlugin({ followPollMs: 10, shell: 'exec bash --noprofile --norc -i' }),
        ]).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: root }))))
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const a = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'a', size: { cols: 200, rows: 20 } })
            const run = yield* kernel.invoke(terminalRun, {
              thread: 't1',
              text: 'echo "folder-ok $PWD"',
              open: ['a'],
              folder,
            })
            assert.strictEqual(run.key, 'a')
            const seen = yield* outputUntil(kernel.stream(terminalFollow, { name: a.name }), `folder-ok ${folder}`)
            assert.include(String(seen), `folder-ok ${folder}`)
          }),
          kernel.invoke(processesShutdown, { confirm: true }).pipe(Effect.ignore),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  // What a code block sends: its own declaration, its templates filled as the page fills them (owner ask ^ekhmzxqr).
  it.live(
    'Run in terminal runs a code block at the thread’s workspace root, wherever its shell moved to',
    () =>
      withTerminalRun({}, ({ kernel, root }) =>
        Effect.gen(function* () {
          const size = { cols: 200, rows: 20 }
          const cursorOf = (name: string) => Effect.map(kernel.invoke(processesLogs, { name, tail: 1 }), logs => logs.cursor)
          /** A press on the block's button: its declared input with the page's facts, and the open terminal's key. */
          const asPressed = (text: string) =>
            Schema.decodeUnknownSync(terminalRun.input)(
              Object.fromEntries([
                ...Object.entries(runCodeBlock.input).map(
                  ([key, value]) => [key, typeof value === 'string' ? value.replaceAll('{threadId}', 't1').replaceAll('{text}', text) : value] as const,
                ),
                ['open', ['a']],
              ]),
            )
          const a = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'a', size })
          const at = yield* cursorOf(a.name)
          yield* kernel.invoke(terminalInput, { name: a.name, data: 'cd / && echo "moved $((6*3))"\r' })
          yield* outputUntil(kernel.stream(terminalFollow, { name: a.name, from: at }), 'moved 18')
          const run = yield* kernel.invoke(terminalRun, asPressed('echo "root $PWD"'))
          assert.strictEqual(run.key, 'a')
          const seen = yield* outputUntil(kernel.stream(terminalFollow, { name: a.name }), `root ${root}`)
          assert.include(String(seen), `root ${root}`)

          // A block that opens with an empty line and a note still runs its command at the root, and the shell takes the
          // next press after it.
          const noted = yield* kernel.invoke(terminalRun, asPressed('\n# a note about it\necho "noted $PWD"'))
          assert.strictEqual(noted.key, 'a')
          yield* outputUntil(kernel.stream(terminalFollow, { name: a.name }), `noted ${root}`)

          // A background job is the block's first line: bash would put a `cd … && … &` list in the background whole, and
          // the lines after it would run in the folder the shell was in.
          const away = yield* cursorOf(a.name)
          yield* kernel.invoke(terminalInput, { name: a.name, data: 'cd / && echo "away $((6*3))"\r' })
          yield* outputUntil(kernel.stream(terminalFollow, { name: a.name, from: away }), 'away 18')
          const background = yield* kernel.invoke(terminalRun, asPressed('sleep 1 &\necho "after-bg $PWD"'))
          assert.strictEqual(background.key, 'a')
          const afterBackground = String(yield* outputUntil(kernel.stream(terminalFollow, { name: a.name }), 'after-bg '))
          assert.include(afterBackground, `after-bg ${root}`)
        }),
      ),
    30_000,
  )

  it.live(
    'Run in terminal refuses a folder that is not a directory before opening a terminal or typing',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-home-' })
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-root-' }))
        const kernel = yield* makeKernel([
          processesPlugin({ home }),
          processesSupervisorPlugin({ home }),
          terminalPlugin({ followPollMs: 10, shell: 'exec bash --noprofile --norc -i' }),
        ]).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: root }))))
        const cursorOf = (name: string) => Effect.map(kernel.invoke(processesLogs, { name, tail: 1 }), logs => logs.cursor)
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const a = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'a', size: { cols: 200, rows: 20 } })
            const at = yield* cursorOf(a.name)
            yield* kernel.invoke(terminalInput, { name: a.name, data: `PS1="P$(printf '>') "\r` })
            yield* outputUntil(kernel.stream(terminalFollow, { name: a.name, from: at }), 'P> ')
            const before = yield* kernel.invoke(processesLogs, { name: a.name, tail: 1 })
            yield* fs.writeFileString(path.join(root, 'not-a-folder'), 'file')
            const missing = 'missing-folder'
            for (const folder of [missing, 'not-a-folder']) {
              const refused = yield* Effect.flip(
                kernel.invoke(terminalRun, {
                  thread: 't1',
                  text: 'echo "escaped $((6*7))"',
                  open: ['a'],
                  folder,
                }),
              )
              assert.strictEqual(refused._tag, 'TerminalRefused')
              if (refused._tag === 'TerminalRefused') {
                assert.include(refused.message, path.join(root, folder))
                assert.include(refused.hint, 'folder')
              }
            }
            const after = yield* kernel.invoke(processesLogs, { name: a.name, tail: 1 })
            assert.strictEqual(after.cursor, before.cursor)
            assert.strictEqual(after.text, before.text)
            assert.deepStrictEqual(
              (yield* kernel.invoke(terminalList, {})).map(terminal => terminal.name),
              [a.name],
            )
          }),
          kernel.invoke(processesShutdown, { confirm: true }).pipe(Effect.ignore),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live('a startup reader never receives the command when the prompt check fails', () =>
    withTerminalRun({ startupMs: 200, shell: 'stty raw -echo; exec cat' }, ({ kernel }) =>
      Effect.gen(function* () {
        const run = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'unexpected-input', open: [] })
        const seen = yield* kernel.stream(terminalFollow, { name: run.name }).pipe(
          Stream.scan(
            () => '',
            (text, event) => text + (event._tag === 'Output' ? event.text : ''),
          ),
          Stream.takeUntil(text => text.includes('unexpected-input') || text.includes('paste the command here')),
          Stream.runLast,
        )
        assert.notInclude(String(seen), 'unexpected-input')
        assert.include(String(seen), 'No command was sent')
      }),
    ),
  )

  it.live(
    'a new terminal whose shell is nu gets the code at its prompt',
    () =>
      // bash under the name `nu`: what is checked is the name in the process table and the terminal's modes.
      withTerminalRun(
        root => ({ shell: `exec '${root}/nu' --noprofile --norc -i` }),
        ({ kernel, fs, path, root }) =>
          Effect.gen(function* () {
            yield* fs.symlink('/bin/bash', path.join(root, 'nu'))
            const run = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "nu $((6*8))"', open: [] })
            const seen = yield* outputUntil(kernel.stream(terminalFollow, { name: run.name }), 'nu 48')
            assert.include(String(seen), 'nu 48')
          }),
      ),
    30_000,
  )

  it.live(
    'Terminal input delivers pieces over 65,536 characters in order without splitting a surrogate pair',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-home-' })
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-root-' }))
        const folder = `big-${'x'.repeat(80)}`
        const folderPath = path.join(root, folder)
        yield* fs.makeDirectory(folderPath)
        // Raw `cat` echoes the keys back byte for byte, fast enough for a 65k line, unlike an interactive line editor.
        const kernel = yield* makeKernel([
          processesPlugin({ home }),
          processesSupervisorPlugin({ home }),
          terminalPlugin({ followPollMs: 10, shell: 'stty raw -echo; echo raw-ready; exec cat' }),
        ]).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: root }))))
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const prefix = `cd '${folderPath}' && `
            const before = 'START-'
            const after = '-END-MARK'
            // The high surrogate sits at index 65,535 of the typed text: 65,536 minus the prefix and `START-` before it.
            const fill = 'a'.repeat(65_535 - prefix.length - before.length)
            const text = `${before}${fill}😀${after}`
            assert.isTrue(text.length <= 65_536)
            const run = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'raw', size: { cols: 80, rows: 24 } })
            yield* outputUntil(kernel.stream(terminalFollow, { name: run.name }), 'raw-ready')
            for (const data of inputPieces(prefix + text)) yield* kernel.invoke(terminalInput, { name: run.name, data })
            const seen = yield* outputUntil(kernel.stream(terminalFollow, { name: run.name }), 'END-MARK')
            assert.include(String(seen), `${prefix}${text}`)
          }),
          kernel.invoke(processesShutdown, { confirm: true }).pipe(Effect.ignore),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'Run in terminal takes an idle terminal while an earlier starting one waits for a gate file',
    () =>
      withTerminalRun(
        // Far above this test's limit: a pick that waits on the starting shell fails instead of passing after a wait.
        { startupMs: 60_000, shell: `[ -f ./wait-for-gate ] && while [ ! -f ./gate ]; do sleep 0.05; done; exec bash --noprofile --norc -i` },
        ({ kernel, fs, path, root }) =>
          Effect.gen(function* () {
            const size = { cols: 200, rows: 20 }
            const startingDir = path.join(root, 'starting')
            yield* fs.makeDirectory(startingDir)
            yield* fs.writeFileString(path.join(startingDir, 'wait-for-gate'), '')
            const starting = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'starting', cwd: startingDir, size })
            const idle = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'idle', size })
            const run = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "idle $((6*7))"', open: ['starting', 'idle'] })
            assert.strictEqual(run.key, 'idle')
            assert.isFalse(yield* fs.exists(path.join(startingDir, 'gate')))
            const seen = yield* outputUntil(kernel.stream(terminalFollow, { name: idle.name }), 'idle 42')
            assert.include(String(seen), 'idle 42')
            yield* kernel.invoke(terminalClose, { name: starting.name })
            yield* kernel.invoke(terminalClose, { name: idle.name })
          }),
      ),
    15_000,
  )

  it.live(
    'Run in terminal keeps a long block from being dropped by a press right behind it',
    () =>
      withTerminalRun({}, ({ kernel }) =>
        Effect.gen(function* () {
          const size = { cols: 200, rows: 20 }
          const a = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'a', size })
          const b = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'b', size })
          assert.strictEqual((yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "ready $((6*7))"', open: ['a'] })).key, 'a')
          yield* outputUntil(kernel.stream(terminalFollow, { name: a.name }), 'ready 42')
          assert.strictEqual((yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "bready $((6*7))"', open: ['b'] })).key, 'b')
          yield* outputUntil(kernel.stream(terminalFollow, { name: b.name }), 'bready 42')
          const text = `echo "first $((6*7))" #${'x'.repeat(20_000)}`
          assert.isTrue(text.length <= 65_536)
          const first = yield* kernel.invoke(terminalRun, { thread: 't1', text, open: ['a'] })
          assert.strictEqual(first.key, 'a')
          const second = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "second $((6*8))"', open: ['a', 'b'] })
          assert.strictEqual(second.key, 'a')
          const seen = String(yield* outputUntil(kernel.stream(terminalFollow, { name: a.name }), 'second 48'))
          assert.include(seen, 'first 42')
          assert.include(seen, 'second 48')
          assert.isBelow(seen.indexOf('first 42'), seen.indexOf('second 48'))
          yield* kernel.invoke(terminalClose, { name: a.name })
          yield* kernel.invoke(terminalClose, { name: b.name })
        }),
      ),
    // The long echo must still exceed echoSettleMs on a fast machine; a loaded one needs room above that.
    60_000,
  )

  it.live(
    'Run in terminal tries the next idle open terminal when one never comes back after Ctrl+C',
    () =>
      withTerminalRun({ startupMs: 3_000 }, ({ kernel }) =>
        Effect.gen(function* () {
          const size = { cols: 200, rows: 20 }
          const cursorOf = (name: string) => Effect.map(kernel.invoke(processesLogs, { name, tail: 1 }), logs => logs.cursor)
          const a = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'a', size })
          let at = yield* cursorOf(a.name)
          yield* kernel.invoke(terminalInput, { name: a.name, data: `PS1="P$(printf '>') "\r` })
          yield* outputUntil(kernel.stream(terminalFollow, { name: a.name, from: at }), 'P> ')
          at = yield* cursorOf(a.name)
          yield* kernel.invoke(terminalInput, {
            name: a.name,
            data: `set +m; trap 'sleep 60' INT; echo "armed $((6*7))"\r`,
          })
          yield* outputUntil(kernel.stream(terminalFollow, { name: a.name, from: at }), 'P> ')
          const b = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'b', size })
          assert.strictEqual((yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "bready $((6*7))"', open: ['b'] })).key, 'b')
          yield* outputUntil(kernel.stream(terminalFollow, { name: b.name }), 'bready 42')
          const result = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "second $((6*8))"', open: ['a', 'b'] })
          assert.strictEqual(result.key, 'b')
          yield* outputUntil(kernel.stream(terminalFollow, { name: b.name }), 'second 48')
          assert.deepStrictEqual((yield* kernel.invoke(terminalList, { thread: 't1' })).map(terminal => terminal.name).toSorted(), [a.name, b.name].toSorted())
          yield* kernel.invoke(terminalClose, { name: a.name })
          yield* kernel.invoke(terminalClose, { name: b.name })
        }),
      ),
    30_000,
  )

  it.live(
    'Run in terminal opens a new terminal when the open shell is bash named tmux at its prompt',
    () =>
      withTerminalRun(
        root => ({ startupMs: 3_000, shell: `exec '${root}/tmux' --noprofile --norc -i` }),
        ({ kernel, fs, path, root }) =>
          Effect.gen(function* () {
            yield* fs.symlink('/bin/bash', path.join(root, 'tmux'))
            const size = { cols: 200, rows: 20 }
            const a = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'a', size })
            assert.notStrictEqual(a.pid, null)
            const cursorOf = (name: string) => Effect.map(kernel.invoke(processesLogs, { name, tail: 1 }), logs => logs.cursor)
            const at = yield* cursorOf(a.name)
            yield* kernel.invoke(terminalInput, { name: a.name, data: `PS1="P$(printf '>') "\r` })
            yield* outputUntil(kernel.stream(terminalFollow, { name: a.name, from: at }), 'P> ')
            // Only the first terminal impersonates tmux. A newly opened one must reach a real shell prompt.
            yield* fs.remove(path.join(root, 'tmux'))
            yield* fs.writeFileString(path.join(root, 'tmux'), '#!/bin/sh\nexec /bin/bash --noprofile --norc -i\n', { mode: 0o755 })
            const second = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "new $((6*8))"', open: ['a'] })
            assert.notStrictEqual(second.key, 'a')
            const seen = yield* outputUntil(kernel.stream(terminalFollow, { name: second.name }), 'new 48')
            assert.include(String(seen), 'new 48')
            yield* kernel.invoke(terminalClose, { name: a.name })
            yield* kernel.invoke(terminalClose, { name: second.name })
          }),
      ),
    30_000,
  )

  it.live(
    'Run in terminal reuses the terminal it just opened for two quick presses with no open terminals',
    () =>
      withTerminalRun({ startupMs: 10_000 }, ({ kernel }) =>
        Effect.gen(function* () {
          const first = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "one $((6*7))"', open: [] })
          const second = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "two $((6*8))"', open: [] })
          assert.strictEqual(second.key, first.key)
          const seen = String(yield* outputUntil(kernel.stream(terminalFollow, { name: first.name }), 'two 48'))
          assert.include(seen, 'one 42')
          assert.isBelow(seen.indexOf('one 42'), seen.indexOf('two 48'))
          // A shell that ended is no longer a candidate.
          yield* kernel.invoke(terminalClose, { name: first.name })
          const third = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "three $((6*9))"', open: [] })
          assert.notStrictEqual(third.key, first.key)
          yield* outputUntil(kernel.stream(terminalFollow, { name: third.name }), 'three 54')
          yield* kernel.invoke(terminalClose, { name: third.name })
        }),
      ),
    30_000,
  )

  it.live(
    'Run in terminal does not reuse a run-tests terminal opened by someone else',
    () =>
      withTerminalRun({}, ({ kernel }) =>
        Effect.gen(function* () {
          const size = { cols: 200, rows: 20 }
          const manual = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'run-tests', size })
          const cursorOf = (name: string) => Effect.map(kernel.invoke(processesLogs, { name, tail: 1 }), logs => logs.cursor)
          const at = yield* cursorOf(manual.name)
          yield* kernel.invoke(terminalInput, { name: manual.name, data: `PS1="P$(printf '>') "\r` })
          yield* outputUntil(kernel.stream(terminalFollow, { name: manual.name, from: at }), 'P> ')
          const run = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "new $((6*7))"', open: [] })
          assert.notStrictEqual(run.key, 'run-tests')
          yield* outputUntil(kernel.stream(terminalFollow, { name: run.name }), 'new 42')
          yield* kernel.invoke(terminalClose, { name: manual.name })
          yield* kernel.invoke(terminalClose, { name: run.name })
        }),
      ),
    30_000,
  )

  it.live(
    'Run in terminal opens a new terminal when open is left out after a press with no open terminals',
    () =>
      withTerminalRun({ startupMs: 10_000 }, ({ kernel }) =>
        Effect.gen(function* () {
          const first = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "first $((6*7))"', open: [] })
          yield* outputUntil(kernel.stream(terminalFollow, { name: first.name }), 'first 42')
          const second = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "second $((6*8))"' })
          assert.notStrictEqual(second.key, first.key)
          yield* outputUntil(kernel.stream(terminalFollow, { name: second.name }), 'second 48')
          yield* kernel.invoke(terminalClose, { name: first.name })
          yield* kernel.invoke(terminalClose, { name: second.name })
        }),
      ),
    30_000,
  )

  it.live(
    'Run in terminal uses one terminal for two presses with no open terminals sent together',
    () =>
      withTerminalRun({ startupMs: 10_000 }, ({ kernel }) =>
        Effect.gen(function* () {
          const [first, second] = yield* Effect.all(
            [
              kernel.invoke(terminalRun, { thread: 't1', text: 'echo "one $((6*7))"', open: [] }),
              kernel.invoke(terminalRun, { thread: 't1', text: 'echo "two $((6*8))"', open: [] }),
            ],
            { concurrency: 2 },
          )
          assert.strictEqual(second.key, first.key)
          const seen = String(yield* outputUntil(kernel.stream(terminalFollow, { name: first.name }), 'two 48'))
          assert.include(seen, 'one 42')
          yield* kernel.invoke(terminalClose, { name: first.name })
        }),
      ),
    30_000,
  )

  it.live(
    'Run in terminal frees a printing shell loop after 1 s and uses the next idle terminal',
    () =>
      withTerminalRun({ startupMs: 30_000 }, ({ kernel, fs, path, root }) =>
        Effect.gen(function* () {
          const size = { cols: 200, rows: 20 }
          const a = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'a', size })
          const b = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'b', size })
          for (const [key, terminal] of [
            ['a', a],
            ['b', b],
          ] as const) {
            assert.strictEqual((yield* kernel.invoke(terminalRun, { thread: 't1', text: `echo "${key}ready $((6*7))"`, open: [key] })).key, key)
            yield* outputUntil(kernel.stream(terminalFollow, { name: terminal.name }), `${key}ready 42`)
          }
          const looping = yield* kernel.invoke(terminalRun, {
            thread: 't1',
            text: 'i=0; while [ ! -f ./stop ]; do echo $((i++)); done',
            open: ['a'],
          })
          assert.strictEqual(looping.key, 'a')
          const second = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "second $((6*8))"', open: ['a', 'b'] })
          assert.strictEqual(second.key, 'b')
          yield* outputUntil(kernel.stream(terminalFollow, { name: b.name }), 'second 48')
          yield* fs.writeFileString(path.join(root, 'stop'), '')
          yield* kernel.invoke(terminalClose, { name: a.name })
          yield* kernel.invoke(terminalClose, { name: b.name })
        }),
      ),
    // Below startupMs: without the fix the pick waits for the printing shell loop until this test's limit.
    20_000,
  )

  it.live(
    'Run in terminal tries at most two open terminals before opening a new one',
    () =>
      withTerminalRun({ startupMs: 600 }, ({ kernel }) =>
        Effect.gen(function* () {
          const size = { cols: 200, rows: 20 }
          const cursorOf = (name: string) => Effect.map(kernel.invoke(processesLogs, { name, tail: 1 }), logs => logs.cursor)
          const a = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'a', size })
          const b = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'b', size })
          const c = yield* kernel.invoke(terminalOpen, { thread: 't1', key: 'c', size })
          const prompt = (name: string, setup = '') =>
            Effect.gen(function* () {
              const at = yield* cursorOf(name)
              yield* kernel.invoke(terminalInput, {
                name,
                data: `${setup}PS1="P$(printf '>') "; echo "ready $((6*7))"\r`,
              })
              yield* outputUntil(kernel.stream(terminalFollow, { name, from: at }), 'P> ')
            })
          // a and b stay silent on Ctrl+C, so each reuse fails after startupMs; c would print and take the code.
          yield* prompt(a.name, `stty intr ""; bind 'set bell-style none'; `)
          yield* prompt(b.name, `stty intr ""; bind 'set bell-style none'; `)
          yield* prompt(c.name)
          const beforeC = yield* cursorOf(c.name)
          const run = yield* kernel.invoke(terminalRun, { thread: 't1', text: 'echo "fresh $((6*8))"', open: ['a', 'b', 'c'] })
          assert.notInclude(['a', 'b', 'c'], run.key)
          assert.match(run.key, /^run-/u)
          yield* outputUntil(kernel.stream(terminalFollow, { name: run.name }), 'fresh 48')
          assert.strictEqual(yield* cursorOf(c.name), beforeC)
          for (const name of [a.name, b.name, c.name, run.name]) yield* kernel.invoke(terminalClose, { name })
        }),
      ),
    30_000,
  )
})
