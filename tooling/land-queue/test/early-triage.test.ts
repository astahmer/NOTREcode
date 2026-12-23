import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it, vi } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * `floor_triage` in `land-git.sh` sorts the floor's reds while the rest of the selection runs. Each case of the stub runs
 * the real `gates()` against a fake checkout whose rest waits for a file, so a lander that waits for the rest fails it.
 */
/** A bound for a gate that hangs: a whole fake gate takes a tenth of it on a loaded host. */
const timeout = 120_000
const stub = new URL('./early-triage-stub.sh', import.meta.url).pathname

const cases = [
  'refuses on a confirmed new red without the rest',
  "lets the rest run past main's red, and refuses its new red",
  "lands main's red alone, the rest having run",
  'lands a floor red that passes alone',
  "does not stop the rest on one host's word",
  "leaves a generated file's reader to the repair",
  'ends the shards and names the red they had finished',
  'ends itself when lint refuses the line anyway',
].map((title, index) => ({ title, number: String(index + 1) }))

const run = (number: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make('bash', [stub, '-', number], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', extendEnv: true }))
      const [code, stdout, stderr] = yield* Effect.all(
        [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
        { concurrency: 'unbounded' },
      )
      assert.strictEqual(Number(code), 0, `${stdout}\n${stderr}`)
      assert.match(stdout, /pass=[1-9]\d* fail=0/u)
    }),
  ).pipe(Effect.provide(NodeServices.layer))

/** Every case at once: a gate waits for its processes more than it computes. */
vi.setConfig({ maxConcurrency: cases.length })

describe.concurrent('early triage', () => {
  for (const { title, number } of cases) it.effect(title, () => run(number), timeout)
})
