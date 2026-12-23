import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ConfigProvider, Effect, Layer, type Scope, Stdio, Stream, Terminal } from 'effect'
import { generatedFor } from '../src/exposed/load.ts'
import { exposedManifest } from '../src/exposed/manifest.ts'
import { exposedPlan } from '../src/exposed/plan.ts'
import { helpTiers } from '../src/help-tiers.ts'
import { stdioOutput } from '../src/output.ts'
import type { CliRequirements } from '../src/runtime.ts'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * `notre --help` lists commands, not flags: planning all the operations' input schemas (`fieldsOf`) was 166 ms of a 480 ms
 * root help, and the screen reads a path, an alias and a summary. The plan the everyday help gets carries no field, and
 * it prints byte for byte what the full plan prints; `--all` and a group's help keep the full plan, because the parser
 * document they print has the flags.
 */

/** What `start.ts` provides a command, over a fresh home and project (the layer `narrow-boot.test.ts` uses). */
const environment = (dirs: Scratch) =>
  Layer.mergeAll(
    NodeServices.layer,
    ConfigProvider.layer(
      ConfigProvider.fromEnv({ env: { HOME: dirs.home, NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project, NOTRECODE_SHARED_SERVER: 'off' } }),
    ),
    stdioOutput.pipe(Layer.provideMerge(Stdio.layerTest({ stdin: Stream.empty }))),
    Layer.succeed(
      Terminal.Terminal,
      Terminal.make({
        columns: Effect.succeed(80),
        rows: Effect.succeed(24),
        size: Effect.die('not a terminal'),
        readInput: Effect.die('not a terminal'),
        readLine: Effect.die('not a terminal'),
        display: () => Effect.void,
      }),
    ),
  )

const live = (name: string, test: () => Effect.Effect<void, unknown, CliRequirements | Scope.Scope>) =>
  it.live(
    name,
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* test().pipe(Effect.provide(environment(dirs)))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    60_000,
  )

describe('the root --help plans no flags', () => {
  live('every command the everyday plan carries has no field, and the screen is byte-identical to the full plan', () =>
    Effect.gen(function* () {
      const generated = yield* generatedFor.args(['--help'])
      assert.isNotEmpty(generated.commands, 'the root help lists the exposed commands')
      for (const command of generated.commands) assert.deepStrictEqual(command.fields, [], `notre --help plans no flag for ${command.path.join(' ')}`)
      const operations = yield* exposedManifest.load({ mode: 'cached', boot: () => Effect.succeed([]) })
      assert.strictEqual(
        helpTiers.render({ generated }),
        helpTiers.render({ generated: { commands: exposedPlan.commands({ operations }) } }),
        'the everyday screen says the same thing from the flagless plan',
      )
    }),
  )

  live('--all and a group help keep the full plan, because their document prints the flags', () =>
    Effect.gen(function* () {
      const all = yield* generatedFor.args(['--help', '--all'])
      const listed = all.commands.find(command => command.path.join(' ') === 'threads list')
      assert.isDefined(listed, '--all lists threads list')
      assert.isNotEmpty(listed?.fields ?? [], '--all keeps the flags: the parser document needs them')
      const group = yield* generatedFor.args(['threads', '--help'])
      const verb = group.commands.find(command => command.path.join(' ') === 'threads list')
      assert.isDefined(verb, "a group's help lists its verbs")
      assert.isNotEmpty(verb?.fields ?? [], "a group's help keeps the flags")
    }),
  )
})
