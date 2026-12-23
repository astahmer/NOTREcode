import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { cliBundle } from '@notrecode/cli-testing/served'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * T10 (`plans/17-verification-debt.md`): `notre upgrade --run` names the update command the install it runs from needs, and
 * runs nothing without `--yes`. `apps/cli/test/upgrade-prefixes.system.test.ts` proves the same classification from
 * installs npm and pnpm actually made; this file proves it from the two layouts those installers write, with one build:
 * `detectInstallation` reads where the code runs, so a bundle under `<prefix>/lib/node_modules/…` is an npm install and a
 * bundle under `<…>/pnpm/global/5/node_modules/…` is a pnpm one.
 *
 * Two traps decide the shape. The temp prefix must not sit under a NOTREcode checkout, or `Checkout.find` walks up from the
 * bundle and calls the install `source` (the system temp directory is outside every checkout). And each layout gets its
 * own copy: reusing one path with `/pnpm/` in it would answer the pnpm command twice and prove half the claim.
 *
 * The fake `npm` and `pnpm` on PATH write a marker if anything spawns them, so "runs nothing" is a file that is absent,
 * not a sentence missing from the output.
 */

/** Runs one command and collects its exit code and both streams. */
const run = (command: string, args: ReadonlyArray<string>, options: { readonly cwd: string; readonly env?: Readonly<Record<string, string>> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(ChildProcess.make(command, [...args], { ...options, extendEnv: true, stdin: 'ignore' }))
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr, exitCode: Number(exitCode) }
    }),
  )

/** The line a run prints for the install kind it recognized, and the one command it would run. */
const installedKind = /^installed {2}(\S+) · (.*) · notre (\S+)$/mu

describe('notre upgrade --run from a real install layout', () => {
  it.live(
    'names the npm command inside an npm prefix and the pnpm command inside a pnpm global directory, and runs neither',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          // A system temp directory: no `apps/cli/build.ts` above it, so the bundle is not mistaken for a checkout.
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-upgrade-kinds-' })
          const home = path.join(scratch, 'home')
          const work = path.join(scratch, 'work')
          const bin = path.join(scratch, 'bin')
          yield* fs.makeDirectory(home, { recursive: true })
          yield* fs.makeDirectory(work, { recursive: true })
          yield* fs.makeDirectory(bin, { recursive: true })

          // One build serves both layouts: the bundle plus its stamp, exactly as a release emits it. `--no-web` keeps the
          // build off the web assets' path: `upgrade --run` reads the install kind, never the UI.
          const dist = yield* cliBundle

          // Each installer's layout. The stamp travels with the copy: it records provenance, and it must not change the
          // install kind the bundle detects for itself.
          const npmDist = path.join(scratch, 'prefix', 'lib', 'node_modules', '@notrecode', 'cli', 'dist')
          const pnpmDist = path.join(scratch, 'pnpm', 'global', '5', 'node_modules', '@notrecode', 'cli', 'dist')
          yield* fs.makeDirectory(path.dirname(npmDist), { recursive: true })
          yield* fs.makeDirectory(path.dirname(pnpmDist), { recursive: true })
          yield* fs.copy(dist, npmDist)
          yield* fs.copy(dist, pnpmDist)
          assert.isTrue(yield* fs.exists(path.join(npmDist, '.source-commit')), 'the build stamp travels with the copy')

          // An `npm` and a `pnpm` that leave a marker: a run that spawned either would write the file this test checks.
          const markers = { npm: path.join(scratch, 'ran-npm'), pnpm: path.join(scratch, 'ran-pnpm') }
          for (const [name, marker] of Object.entries(markers))
            yield* fs.writeFileString(path.join(bin, name), `#!/bin/sh\nprintf '%s' "$0 $*" > ${JSON.stringify(marker)}\nexit 0\n`)
          yield* Effect.forEach(Object.keys(markers), name => run('chmod', ['755', path.join(bin, name)], { cwd: scratch }))

          const upgrade = (entry: string) =>
            run('node', [entry, 'upgrade', '--run'], {
              cwd: work,
              // The fake installers first, so a spawn would hit them; the rest of PATH still resolves `node`'s tools.
              env: {
                HOME: home,
                NOTRECODE_HOME: home,
                NOTRECODE_SHARED_SERVER: 'off',
                PATH: `${bin}:${globalThis.process.env.PATH ?? ''}`,
              },
            })

          const fromNpm = yield* upgrade(path.join(npmDist, 'notre.mjs'))
          assert.strictEqual(fromNpm.exitCode, 0, fromNpm.stderr)
          assert.include(fromNpm.stdout, 'would run  npm install --global @notrecode/cli@latest', fromNpm.stdout)
          assert.notInclude(fromNpm.stdout, 'pnpm add --global', 'an npm install is not upgraded with pnpm')
          const npmEvidence = installedKind.exec(fromNpm.stdout)?.[2] ?? ''
          assert.isTrue(npmEvidence.startsWith(npmDist), `the evidence is where the code runs: ${fromNpm.stdout}`)

          const fromPnpm = yield* upgrade(path.join(pnpmDist, 'notre.mjs'))
          assert.strictEqual(fromPnpm.exitCode, 0, fromPnpm.stderr)
          assert.include(fromPnpm.stdout, 'would run  pnpm add --global @notrecode/cli@latest', fromPnpm.stdout)
          assert.notInclude(fromPnpm.stdout, 'npm install --global', 'a pnpm install is not upgraded with npm')
          const pnpmEvidence = installedKind.exec(fromPnpm.stdout)?.[2] ?? ''
          assert.isTrue(pnpmEvidence.startsWith(pnpmDist), `the evidence is where the code runs: ${fromPnpm.stdout}`)

          // Without `--yes` the command is printed and nothing else happens: no `ran` line, and neither installer ran.
          for (const answer of [fromNpm, fromPnpm]) {
            assert.notMatch(answer.stdout, /^ran {8}/mu)
            assert.include(answer.stdout, 'changed    nothing · the update command above ran nowhere')
            assert.include(answer.stdout, 'next       `notre upgrade --run --yes` runs it')
          }
          assert.isFalse(yield* fs.exists(markers.npm), '`notre upgrade --run` without --yes spawned npm')
          assert.isFalse(yield* fs.exists(markers.pnpm), '`notre upgrade --run` without --yes spawned pnpm')
        }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
      ),
    // One bundle build (~20 s on the landing host) plus two runs of it.
    120_000,
  )
})
