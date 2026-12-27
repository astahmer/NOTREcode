import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const Closure = Schema.fromJsonString(Schema.Array(Schema.Struct({ url: Schema.String, from: Schema.String })))

/**
 * The agent loop's implementation: its entry points, the turn engine and what the plugin contributes. The contracts,
 * settings and pure helpers other plugins import from it (`contracts.ts`, `question-board.ts`, `tool-name.ts`…) are not:
 * they define operations and read data, and a plugin that is on may need them while the loop is off.
 */
const implementation = /\/plugins\/agent-loop\/src\/(?:index|plugin|engine|turn|steering|contributions\/[^/]+)\.ts$/u

/** The implementation files a client evaluated, each with the file that imported it. */
const loopCode = (loaded: typeof Closure.Type) => {
  const inCheckout = (url: string) => url.replace(/^.*\/(plugins|packages)\//u, '$1/')

  return loaded.flatMap(({ url, from }) => (implementation.test(url) ? [`${inCheckout(url)} (imported by ${inCheckout(from)})`] : []))
}

/** Opens a local client on `home` in a process of its own, under the probe that lists every module it evaluates. */
const localClosure = (home: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const probe = path.join(import.meta.dirname, 'local-closure-probe.ts')
      const child = yield* spawner.spawn(
        ChildProcess.make('node', [probe, home], { cwd: path.join(import.meta.dirname, '..'), extendEnv: true, stdin: 'ignore' }),
      )
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )
      assert.strictEqual(Number(exitCode), 0, `the probe failed: ${stderr}`)
      const line = stdout.split('\n').find(each => each.startsWith('local-closure\t'))
      assert.isDefined(line, `the probe printed no local-closure line: ${stdout}`)
      return yield* Schema.decodeUnknownEffect(Closure)(line?.slice('local-closure\t'.length))
    }),
  )

// Two client boots, each in a fresh node process: tens of seconds on a loaded machine.
const boots = 120_000

/**
 * The SDK opens the runtime through the plugins' own loaders (`plugins/*\/src/builtin.ts`), so a script that turns the
 * agent loop off pays for none of its code. Planted fault: import `agentLoopPlugin` from `@notrecode/agent-loop` beside
 * `@notrecode/agent-loop/tool-name` in `plugins/agent-toolkit/src/toolkit.ts`; the package's index pulls the engine back in.
 */
describe('a local client without the agent loop', () => {
  it.live(
    'evaluates none of the loop’s implementation, and all of it once the loop is on',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-sdk-closure-' })
        const off = path.join(root, 'off')
        yield* fs.makeDirectory(off, { recursive: true })
        yield* fs.writeFileString(path.join(off, 'config.json'), JSON.stringify({ plugins: { builtin: { 'agent-loop': { enabled: false } } } }))
        assert.deepStrictEqual(loopCode(yield* localClosure(off)), [], 'a client without the agent loop evaluated its code')

        const on = path.join(root, 'on')
        yield* fs.makeDirectory(on, { recursive: true })
        assert.isTrue(
          loopCode(yield* localClosure(on)).some(each => each.startsWith('plugins/agent-loop/src/plugin.ts')),
          'the probe sees the loop’s code once it is on',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    boots,
  )
})
