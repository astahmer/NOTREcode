import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { BootTrace } from '@notrecode/kernel/boot-trace'
import { Effect, Schema, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * Every Tab in a shell runs `notre __complete`, so what that call boots is what a person waits for between keystrokes.
 * The kernel already writes one `plugin setup` row per plugin a boot sets up, and one row per boot phase
 * (`NOTRECODE_BOOT_TRACE=1`); the counter reads that real instrumentation rather than trusting a call site, and it is
 * armed here because a test drives `runCli` directly, bypassing `start.ts` (the one place that arms it from the
 * environment). The two tests are sequential on purpose: the rows are process-wide, so a delta means this call.
 */
BootTrace.enable()

const bootsSoFar = (): number =>
  BootTrace.report()
    .split('\n')
    .filter(line => line.startsWith('  plugin setup')).length

const complete = (dirs: { readonly home: string; readonly project: string }, words: ReadonlyArray<string>) =>
  Effect.map(runCliIn({ home: dirs.home, project: dirs.project, args: ['__complete', '--', ...words] }), result =>
    result.stdout.split('\n').filter(line => line.length > 0),
  )

// The file's first call imports the world; a value completion boots a runtime (150 ms of it plugin resolution on the
// bundle), and both run on a machine shared with other checkouts.
const bootsRuntime = 60_000

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), bootsRuntime)

describe('what a completion boots', () => {
  /**
   * The words a person tabs through: a command name, a group's verb, and a flag. All three are plain data — the command
   * table, the generated plan and the spec effect/cli parses with — so none of them builds a runtime layer.
   *
   * A top-level empty word and a generated root (`notre backl<Tab>`) are deliberately not asserted here: from a source
   * checkout the shipped snapshot is the last build's, which this checkout may already have moved past, so the table a
   * command word is listed from is refreshed by one boot (`exposed/manifest.ts#snapshotIsTheTable` waits for
   * `NOTRE_BUILD_ID`). On the bundle both answer with no plugin set up; the numbers are in this change's body.
   */
  live('a command word, a group verb and a flag answer with no runtime layer', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const before = bootsSoFar()
      assert.deepStrictEqual(yield* complete(dirs, ['thr']), ['threads'])
      assert.include(yield* complete(dirs, ['threads', 'l']), 'list')
      assert.include(yield* complete(dirs, ['threads', 'list', '--l']), '--limit')
      assert.strictEqual(bootsSoFar() - before, 0, 'a word, verb or flag completion built a runtime layer')
    }),
  )

  // The ids live in SQLite, so this one boots: one layer for a value is the trade the order makes, a word pays nothing.
  live('a value that reads data still boots, and answers', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const created = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', 'complete me', '--json'] })
      const thread = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))(created.stdout)
      const before = bootsSoFar()
      assert.deepStrictEqual(yield* complete(dirs, ['threads', 'show', '']), [thread.id])
      assert.isAbove(bootsSoFar() - before, 0, 'a value completion reads live data, so it builds a runtime layer')
    }),
  )
})
