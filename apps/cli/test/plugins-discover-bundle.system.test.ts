import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { cliBundle } from '@notrecode/cli-testing/served'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { DiscoverAnswer, DiscoverListing } from '@notrecode/plugin-manager/cli/discover'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const root = new URL('../../../', import.meta.url)

/**
 * `notre plugins discover` out of the shipped bundle (the 2026-12-01 CLI quality session, plugin #9): an installed `notre`
 * has no checkout beside it, so the marketplace it reads (`plugins.catalog`, fed by `marketplace.gen.json`, which the
 * plugin manager imports) must ride inside the bundle. The bundle here is a real `apps/cli/build.ts` run into a scratch
 * directory, invoked from outside the repository, because a source run would hide a missing file.
 */

interface Run {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** One child process to completion, with what it printed on both streams. */
const run = (options: { readonly command: ReadonlyArray<string>; readonly cwd: string; readonly env?: Record<string, string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const [binary = 'node', ...rest] = options.command
    const child = yield* spawner.spawn(ChildProcess.make(binary, rest, { cwd: options.cwd, env: options.env ?? {}, extendEnv: true }))
    const [stdout, stderr] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr))], {
      concurrency: 2,
    })

    return { code: Number(yield* child.exitCode), stdout, stderr }
  })

/** The `$ …` recording line, then stdout, then the rendered `error:`/`hint:` lines when the command failed. */
const recording = (command: string, result: Run) =>
  [
    `$ ${command}`,
    ...(result.stdout.trimEnd() === '' ? [] : [result.stdout.trimEnd()]),
    ...(result.code === 0 ? [] : [`error: exit ${result.code}`, ...(result.stderr.trimEnd() === '' ? [] : [result.stderr.trimEnd()])]),
  ].join('\n')

describe('notre plugins discover from the build', () => {
  it.live(
    'reads the catalog the bundle carries when the checkout is not beside it',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* path.fromFileUrl(root)
          const dirs = yield* scratch
          const dist = yield* cliBundle
          const bundle = path.join(dist, 'notre.mjs')
          assert.isTrue(yield* fs.exists(bundle), `apps/cli/build.ts wrote ${bundle}`)

          // A first-time install: a home and a working directory, neither of them the repository. The public catalog is off,
          // so what this proves is the catalog inside the bundle, not the network.
          yield* fs.makeDirectory(dirs.home, { recursive: true })
          yield* fs.writeFileString(
            path.join(dirs.home, 'config.json'),
            JSON.stringify({ plugins: { builtin: { 'plugin-manager': { config: { catalog: { enabled: false } } } } } }),
          )
          const env = { NOTRECODE_HOME: dirs.home, HOME: dirs.home }
          const bundleCommand = (args: ReadonlyArray<string>) => ['node', bundle, ...args]
          const bundleRun = (args: ReadonlyArray<string>) => run({ command: bundleCommand(args), cwd: dirs.project, env })

          const one = yield* bundleRun(['plugins', 'discover', 'reviews', '--json'])
          assert.strictEqual(one.code, 0, `a bundle finds its own catalog: ${one.stderr}`)
          const answer = Schema.decodeUnknownSync(Schema.fromJsonString(DiscoverAnswer))(one.stdout)
          assert.strictEqual(answer.entry.id, 'reviews')
          assert.isAbove(answer.entry.declaredFeatures.length, 0, 'the bundle carries the features each plugin declares')

          const every = yield* bundleRun(['plugins', 'discover', '--json'])
          assert.strictEqual(every.code, 0, every.stderr)
          const listing = Schema.decodeUnknownSync(Schema.fromJsonString(DiscoverListing))(every.stdout)
          assert.deepStrictEqual(listing.sources, [])
          assert.include(
            listing.entries.map(row => row.id),
            'reviews',
            `the bundle lists the built-ins: ${every.stdout.slice(0, 400)}`,
          )

          const human = yield* bundleRun(['plugins', 'discover', 'reviews'])
          assert.strictEqual(human.code, 0, human.stderr)
          assert.match(human.stdout, /^[●○] reviews /m, human.stdout)
          assert.notInclude(human.stdout, project, 'a bundle never prints a path under the checkout')

          // The JSON answers are what the test reads; the recording keeps their head, so the transcript stays readable
          // (the `…` cut is the artifacts/README convention for a long enumeration).
          const head = (text: string, count: number) => {
            const lines = text.trimEnd().split('\n')
            return lines.length <= count ? `${text.trimEnd()}\n` : `${lines.slice(0, count).join('\n')}\n  …\n`
          }

          yield* recordOutput({
            directory: 'apps/cli/artifacts',
            name: 'plugins-discover-bundle',
            command: 'notre plugins discover out of the bundle, from a home outside the checkout',
            text: `${[
              recording(bundleCommand(['plugins', 'discover', 'reviews']).join(' '), human),
              recording(`${bundleCommand(['plugins', 'discover', 'reviews', '--json']).join(' ')}   # head only`, { ...one, stdout: head(one.stdout, 3) }),
            ].join('\n\n')}\n`,
            replace: [
              [dirs.home, '<home>'],
              [dirs.project, '<project>'],
              [dist, '<dist>'],
            ],
          })
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    // A rolldown bundle and three bundle boots.
    300_000,
  )
})
