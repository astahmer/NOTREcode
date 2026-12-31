import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import type { ReplCalls } from '@notrecode/agent-loop/cli/turn'
import { failure, Output } from '@notrecode/cli-plugin'
import { Effect, FileSystem, Layer, Path, Queue, Ref, Stream, Stdio, Terminal } from 'effect'
import { type ReplGenerated, replLoop, type ReplShell, ReplWelcome } from '../src/repl-loop.ts'

/**
 * `cli-repl.look`: the `transcript` look draws a welcome block and a `>` prompt with no thread id. The banner and the first
 * prompt come before the runtime boots, so they read the copy of the setting the home keeps (`repl-look`), never a call;
 * a home with no copy yet waits for the setting once.
 */

/** A line-mode terminal fed from a list: `readLine` returns each line, then fails like a closed stdin. */
const scriptedTerminal = (lines: ReadonlyArray<string>) =>
  Layer.effect(
    Terminal.Terminal,
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<string, Terminal.QuitError>()
      for (const line of lines) yield* Queue.offer(queue, line)
      yield* Queue.fail(queue, new Terminal.QuitError({}))

      return Terminal.make({
        columns: Effect.succeed(80),
        rows: Effect.succeed(24),
        size: Effect.die('not a terminal'),
        readInput: Effect.die('not a terminal'),
        readLine: Queue.take(queue),
        display: () => Effect.void,
      })
    }),
  )

/** Records every call; `config.resolve` answers `look` when one is given, every other call fails like an unreached boot. */
const recordedCalls = (log: Ref.Ref<ReadonlyArray<string>>, look?: string): ReplCalls => {
  const record = (label: string) =>
    Effect.andThen(
      Ref.update(log, current => [...current, label]),
      Effect.fail(failure('the boot was not reached', 'This test stops at the first call the REPL makes.', 'operation_failed')),
    )
  return {
    invoke: operation =>
      operation.id === 'config.resolve' && look !== undefined
        ? Effect.as(Ref.update(log, current => [...current, `call ${operation.id}`]), { value: look } as never)
        : record(`call ${operation.id}`),
    stream: operation => Stream.fromEffect(record(`stream ${operation.id}`)),
    invokeEncoded: operationId => record(`call ${operationId}`),
    streamEncoded: operationId => Stream.fromEffect(record(`stream ${operationId}`)),
  }
}

/** A shell with no commands of its own: nothing here reaches a table or a generated command. */
const emptyShell: ReplShell<ReplGenerated, never> = {
  tableCommands: [],
  generatedCommands: Effect.succeed([]),
  generatedFor: () => Effect.succeed(undefined),
  slashFallback: () => Effect.void,
  runGenerated: () => Effect.void,
}

/** Every line the loop writes, in order, whichever stream it went to. */
const capturedOutput = (written: Ref.Ref<ReadonlyArray<string>>) => {
  const push = (text = '') => Ref.update(written, current => [...current, text])
  return Layer.succeed(Output, { write: push, line: push, status: push, diagnostic: push })
}

const noOptions = { agent: undefined, model: undefined, thread: undefined, continueLast: false, resumePick: false, initialPrompt: undefined }

/**
 * The REPL's first screen on a home that kept `look`, with `/exit` typed at its first prompt, the calls it made and the copy
 * the home keeps afterwards. `setting` is what `cli-repl.look` resolves to; with none, the call fails like an unreached boot.
 */
const firstScreen = (look: string | undefined, setting?: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-cli-repl-look-' })
    const home = path.join(root, 'home')
    yield* fs.makeDirectory(home, { recursive: true })
    if (look !== undefined) yield* fs.writeFileString(path.join(home, 'repl-look'), `${look}\n`)
    const written = yield* Ref.make<ReadonlyArray<string>>([])
    const log = yield* Ref.make<ReadonlyArray<string>>([])
    yield* replLoop({ calls: recordedCalls(log, setting), shell: emptyShell, home, project: '/work/app', options: { ...noOptions, model: 'sonnet' } }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          Stdio.layerTest({ stdin: Stream.make(new TextEncoder().encode('/exit\n')), stdinIsTerminal: Effect.succeed(false) }),
          scriptedTerminal(['/exit']),
          capturedOutput(written),
        ),
      ),
    )

    const kept = yield* fs.readFileString(path.join(home, 'repl-look')).pipe(Effect.orElseSucceed(() => ''))
    const writtenRows = yield* Ref.get(written)
    const calls = yield* Ref.get(log)

    return { written: writtenRows, calls, kept: kept.trim() }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie)

describe('the REPL look', () => {
  // Planted fault: read `cli-repl.look` through a call before the banner, and the first screen waits on the boot.
  it.live('a home that kept the transcript look opens on the welcome block and a > prompt, before any call', () =>
    Effect.gen(function* () {
      const screen = yield* firstScreen('transcript')
      assert.strictEqual(screen.written[0], ReplWelcome.block({ version: '', model: 'sonnet', project: '/work/app', columns: 80 }))
      assert.include(screen.written, '> ')
      assert.isFalse(screen.written.some(text => text.includes('notre ›') || text.includes('NOTREcode REPL ·')))
      assert.deepStrictEqual(screen.calls, [])
    }),
  )

  // Planted fault: draw the banner from the kept copy alone, and the first REPL after a pack install shows the bracketed one.
  it.live('a home that kept nothing waits for the setting once, so the first REPL after an install has the pack look', () =>
    Effect.gen(function* () {
      const screen = yield* firstScreen(undefined, 'transcript')
      assert.strictEqual(screen.written[0], ReplWelcome.block({ version: '', model: 'sonnet', project: '/work/app', columns: 80 }))
      assert.include(screen.written, '> ')
      assert.deepStrictEqual(screen.calls, ['call config.resolve'])
      assert.strictEqual(screen.kept, 'transcript')
    }),
  )

  it.live('a home that kept nothing keeps the bracketed banner and prompt', () =>
    Effect.gen(function* () {
      const screen = yield* firstScreen(undefined)
      assert.include(screen.written[0] ?? '', 'NOTREcode REPL ·')
      assert.include(screen.written, 'notre › ')
    }),
  )

  it('the welcome block frames the version, the model and the folder in one box', () => {
    const lines = ReplWelcome.block({ version: '0.2.0', model: undefined, project: '/work/app', columns: 80 }).split('\n')
    assert.include(lines[1] ?? '', '◆ NOTREcode v0.2.0')
    assert.isTrue(lines.some(line => line.includes('model  the configured default')))
    assert.isTrue(lines.some(line => line.includes('cwd    /work/app')))
    assert.strictEqual(new Set(lines.map(line => line.length)).size, 1, 'every row of the box is as wide as its frame')
  })

  it('a long folder keeps its end and the box never runs past the terminal', () => {
    const lines = ReplWelcome.block({ version: '0.2.0', model: undefined, project: `/home/someone/${'deep/'.repeat(30)}app`, columns: 60 }).split('\n')
    assert.isTrue(lines.every(line => line.length <= 60))
    assert.isTrue(lines.some(line => line.includes('…') && line.includes('deep/app')))
  })
})
