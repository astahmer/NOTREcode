import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Record, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * `shard-unit.ts` against the fake fleet the shell stubs carry: the queue hands out files, a dead host's files are
 * retried elsewhere, a selected list and an empty one behave, and a host that is landing is left alone.
 */
const timeout = 90_000
const queueStub = new URL('./queue-stub.sh', import.meta.url).pathname
const shardUnit = new URL('../shard-unit.ts', import.meta.url).pathname
const capacityStub = new URL('./capacity-stub.sh', import.meta.url).pathname

/** Without the settings of a gate that runs this file in a shard of its own: its `SHARD_FILES` replaced the fixture's. */
const inherited = Record.filter(globalThis.process.env, (value, name): value is string => value !== undefined && !name.startsWith('SHARD_'))

const exec = (input: { readonly command: string; readonly args: ReadonlyArray<string>; readonly cwd?: string; readonly env?: Record<string, string> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(
        ChildProcess.make(input.command, [...input.args], {
          cwd: input.cwd,
          env: { ...inherited, ...input.env },
          extendEnv: false,
          stdin: 'ignore',
        }),
      )
      const [exitCode, stdout, stderr] = yield* Effect.all(
        [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
        { concurrency: 'unbounded' },
      )

      return { code: Number(exitCode), stdout, stderr }
    }),
  )

/** One part of a stub: each builds a fake fleet of its own, so the parts share nothing. */
const runStub = (stub: string, part: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const result = yield* exec({ command: 'bash', args: [stub, shardUnit, part], env: { STUB_DEBUG: '1' } })
    const kept = /kept (\S+)/u.exec(result.stderr)?.[1]
    if (result.code !== 0 || !/pass=[1-9]\d* fail=0/u.test(result.stdout)) {
      const evidence: Array<string> = []
      if (kept !== undefined) {
        const runs = (yield* fs.readDirectory(kept)).filter(name => /^run\w+$/u.test(name))
        for (const run of runs.sort()) {
          const dir = `${kept}/${run}`
          const files = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
          for (const name of files.filter(name => /\.(log|note|failed|counts|rc|shipped)$|^hosts\.active$/u.test(name)).sort()) {
            const text = yield* fs.readFileString(`${dir}/${name}`).pipe(Effect.orElseSucceed(() => ''))
            evidence.push(`--- ${run}/${name}\n${text}`)
          }
        }
        const calls = yield* fs.readFileString(`${kept}/calls`).pipe(Effect.orElseSucceed(() => ''))
        evidence.push(`--- calls\n${calls}`)
        yield* fs.remove(kept, { recursive: true, force: true }).pipe(Effect.ignore)
      }
      assert.fail(`${result.stdout}\n${result.stderr}\n${evidence.join('\n')}`)
    }
    if (kept !== undefined) yield* fs.remove(kept, { recursive: true, force: true }).pipe(Effect.ignore)

    return result
  })

const stubCases = [
  ['the shared queue: every file once where the plan puts it, a red file leaves the run at 1', queueStub, 'green'],
  ['a host that dies stops claiming, and the others run its files', queueStub, 'dead'],
  ['a helper that never ends its batch: a free host takes the files back, a red from either side counts, and a healthy one keeps its files', queueStub, 'late'],
  ['every host drops its first batch: the rest is retried, and never green when none completes', queueStub, 'dropped'],
  ['a selected list runs alone, and an empty one runs nothing', queueStub, 'selected'],
  ["the line's own host-bound file also runs on one other host", queueStub, 'away'],
  ["the line's own file when the other host dies, none answers or it is quarantined", queueStub, 'away-lost'],
  ['the queue host waits for the floor while the others start', queueStub, 'floor'],
  ['the last host runs everything left in one run: alone from the start, and after the other one dropped out halfway', queueStub, 'alone'],
  ["a gate's likely reds and direct tests are claimed before every other file", queueStub, 'first'],
  ['a prepared tree is not sent again, unless it or the host changed', queueStub, 'prepared'],
  ['a host with a nearly full disk gets no share and no files', queueStub, 'disk'],
  ['an unreachable, a one-worker and a landing host: who is taken, and who is left alone', capacityStub, 'all'],
] as const

describe.concurrent('shard-unit', () => {
  /**
   * The stub cases are a fleet of fake *Linux* hosts: the probe a shard host answers reads `/proc/loadavg`,
   * `/proc/meminfo` and `ps -eLo cls=`. Off Linux each fake host answers nothing, reads as unusable, and only the local
   * host runs files, so the cases assert a fleet this machine cannot simulate.
   */
  const notLinux = globalThis.process.platform !== 'linux'

  for (const [title, stub, part] of stubCases) it.effect.skipIf(notLinux)(title, () => runStub(stub, part).pipe(Effect.provide(NodeServices.layer)), timeout)
})
