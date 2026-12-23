import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { processesList, processesShutdown } from '@notrecode/processes/contracts'
import { processesPlugin, processesSupervisorPlugin } from '@notrecode/processes'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { ConfigProvider, Effect, FileSystem, Stream } from 'effect'
import { terminalClose, terminalFollow, terminalInput, terminalList, terminalOpen } from '../src/contracts.ts'
import { terminalPlugin } from '../src/plugin.ts'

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
})
