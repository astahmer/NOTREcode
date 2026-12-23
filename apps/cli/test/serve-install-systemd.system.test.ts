import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { serveUnit, type ServiceCommand } from '../src/commands/serve-install.ts'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * plans/17 SEC3, the Linux half: `notre serve install` writes a systemd user unit, and nothing ever handed one to systemd
 * itself. The unit's shape was asserted as text (`serve-install.test.ts`), and the macOS half generates the agent for an
 * argv whose paths hold spaces and `&` for Apple's own parser (`serve-install-launchd.system.test.ts`). Here that argv
 * goes to `systemd-analyze --user verify`: the generator's `ExecStart` quoting must be accepted, and the unquoted form —
 * the mutation, applied in memory and never installed — must be refused. A parser that accepted both would prove nothing.
 *
 * A user unit is what this writes, so the test writes only into a scratch directory: it never touches
 * `~/.config/systemd/user` and never asks `systemctl` to load anything.
 */

const candidates = ['/usr/bin/systemd-analyze', '/bin/systemd-analyze', '/usr/local/bin/systemd-analyze']

/** `systemd-analyze` where this machine keeps it, or `undefined` on a host without one (the test then skips). */
const analyze = await Effect.runPromise(
  Effect.findFirst(candidates, candidate =>
    FileSystem.FileSystem.use(fs => fs.exists(candidate)).pipe(
      Effect.orElseSucceed(() => false),
      Effect.provide(NodeServices.layer),
    ),
  ).pipe(
    Effect.map(found => (found._tag === 'Some' ? found.value : undefined)),
    Effect.orElseSucceed(() => undefined),
  ),
)

/** One finished command: what it wrote and how it exited. */
const run = (command: string, args: ReadonlyArray<string>, cwd: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(ChildProcess.make(command, [...args], { cwd, stdin: 'ignore' }))
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr, exitCode: Number(exitCode) }
    }),
  ).pipe(Effect.catchTag('PlatformError', error => Effect.succeed({ stdout: '', stderr: error.message, exitCode: 1 })))

describe.skipIf(analyze === undefined)(`notre serve install: the systemd user unit (${analyze ?? 'no systemd-analyze'})`, () => {
  it.live(
    'systemd accepts the unit generated for an argv with a space and &, and refuses the unquoted one',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const binary = analyze ?? ''
          // A path a person can produce (`/opt/notre proof & co`): both characters a naive generator splits on, in the
          // executable, in an argument, in the home and in the working directory.
          const space = path.join(dirs.root, 'notre proof & co')
          const bin = path.join(space, 'bin')
          yield* fs.makeDirectory(bin, { recursive: true })
          // `verify` runs its checks against the first word of `ExecStart`, so the executable has to exist: a symlink to
          // this process's own Node keeps the file honest, and no build is needed to reach it.
          const executable = path.join(bin, 'node copy')
          yield* fs.symlink(globalThis.process.execPath, executable)
          const command: ServiceCommand = {
            executable,
            args: [path.join(space, 'dist', 'notre bundle.mjs'), 'serve', '--host', '100.64.12.34', '--port', '7340'],
          }
          const text = serveUnit.systemdUnit({
            command,
            home: path.join(space, 'home & data'),
            workingDirectory: path.join(space, 'project & notes'),
            host: '100.64.12.34',
            port: 7340,
          })
          assert.include(text, `ExecStart="${executable}"`, 'an argument with a space and `&` is quoted')

          const file = path.join(dirs.root, serveUnit.fileNameOf('systemd'))
          yield* fs.writeFileString(file, text)
          const verified = yield* run(binary, ['--user', 'verify', file], dirs.root)
          assert.strictEqual(verified.exitCode, 0, `systemd would refuse this unit: ${verified.stderr}${verified.stdout}`)

          // The mutation, in memory and never installed: the shape a generator that forgot to quote would write.
          const unquoted = text.replace(`ExecStart="${executable}"`, `ExecStart=${executable}`)
          assert.notStrictEqual(unquoted, text, 'the fixture carries a space and `&`, so there is a quote to mutate')
          const mutated = path.join(dirs.root, `${serveUnit.fileNameOf('systemd')}.mutated.service`)
          yield* fs.writeFileString(mutated, unquoted)
          const refused = yield* run(binary, ['--user', 'verify', mutated], dirs.root)
          assert.notStrictEqual(refused.exitCode, 0, `systemd accepted an unquoted ExecStart, so the verify above proves nothing:\n${unquoted}`)
          // The refusal names the word systemd took for the executable: the path cut at its first space.
          assert.include(`${refused.stderr}${refused.stdout}`, 'not executable')
        }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
      ),
    // Two `systemd-analyze` runs on files this test wrote; a loaded machine is the only reason it would need more.
    30_000,
  )
})
