import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CommandSpec } from 'effect/cli'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, type Scope, Stdio, Stream } from 'effect'
import { cliTree } from '../src/cli.ts'
import { exposedManifest } from '../src/exposed/manifest.ts'
import { exposedPlan } from '../src/exposed/plan.ts'
import { bufferedOutput } from '../src/output.ts'
import { withCliRuntime } from '../src/runtime.ts'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

/**
 * Every `→` line the timeline prints is a command a person can paste. The adapters name it, so the check runs over their
 * sources and parses each `notre …` against the real command tree: `notre runs inspect <id>` was a dead end (unknown
 * subcommand, QA 2026-11-26, B17).
 */
const adapterSources = [
  'plugins/runs/src/activity.ts',
  'plugins/decisions/src/activity.ts',
  'plugins/triggers/src/activity.ts',
  'plugins/server-clients/src/activity.ts',
  'plugins/activity/src/plugin-history.ts',
  'plugins/activity/src/plugin.ts',
  'plugins/activity/src/contracts.ts',
]

/** The words right after each `notre` in the source, up to the first word that cannot be a command word. */
const commandWords = (text: string): ReadonlyArray<ReadonlyArray<string>> =>
  [...text.matchAll(/notre ((?:[a-z0-9-]+ ?)+)/gu)]
    .map(match =>
      (match[1] ?? '')
        .trim()
        .split(' ')
        .filter(word => word.length > 0),
    )
    .filter(words => words.length > 0)

describe('every command an activity row suggests exists', () => {
  live(
    'each `notre …` in the activity adapters parses against the real command tree',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const environment = ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: { HOME: dirs.home, NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project, NOTRECODE_SHARED_SERVER: 'off' },
          }),
        )
        const output = yield* bufferedOutput
        // `notre --help` prints the hand-written tree and never boots, so a fresh home has no cached manifest and its
        // generated verbs (`notre runs show`) are missing. Boot the runtime as `notre` does when the manifest is stale, then
        // read back the manifest it wrote: the generated half of the tree is the one a reader gets.
        yield* withCliRuntime(({ kernel }) => exposedManifest.write(kernel)).pipe(
          Effect.provide(Layer.mergeAll(environment, output.layer, Stdio.layerTest({ stdin: Stream.empty }))),
          Effect.scoped,
        )
        const operations = yield* exposedManifest.load({ mode: 'cached', boot: () => Effect.succeed([]) }).pipe(Effect.provide(environment))
        assert.isAbove(operations.length, 0, 'the boot wrote the cached manifest `notre --help` reads')
        const tree = cliTree.make({ commands: exposedPlan.commands({ operations }) })

        const repository = path.resolve(import.meta.dirname, '..', '..', '..')
        let checked = 0
        for (const file of adapterSources) {
          const source = yield* fs.readFileString(path.join(repository, file))
          for (const words of commandWords(source)) {
            // Walk the words while they are real command words; a leaf command takes the rest as arguments (`<id>`, flags).
            let resolved: ReturnType<typeof CommandSpec.resolve> = CommandSpec.resolve(tree, ['notre'])
            let depth = 0
            for (const index of words.keys()) {
              const next = CommandSpec.resolve(tree, ['notre', ...words.slice(0, index + 1)])
              if (Option.isNone(next)) break
              resolved = next
              depth = index + 1
            }
            assert.isTrue(Option.isSome(resolved), `${file}: "\`notre ${words.join(' ')}\`" is not a command`)
            if (depth === 0) continue
            const command = Option.getOrThrow(resolved)
            const cut = words.slice(depth).filter(word => !word.startsWith('-'))
            // A bare group prints its help (golden rule 11); a word that is not one of its subcommands is the dead end.
            if (command.subcommands.length > 0 && cut.length > 0)
              assert.fail(
                `${file}: "\`notre ${words.join(' ')}\`" stops at the group \`notre ${words.slice(0, depth).join(' ')}\`; no subcommand \`${cut[0] ?? ''}\``,
              )
            checked += 1
          }
        }
        assert.isAbove(checked, 5, 'the adapters name the command each row digs in with')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    // One full runtime boot (for the cached manifest) plus reading seven sources.
    60_000,
  )
})
