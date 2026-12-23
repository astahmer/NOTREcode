import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/**
 * Two user-facing queries the night review found unexposed (`runs.simulate`, `watchtower.runs`) now have a channel, and
 * this drives the `notre` command the exposure entry generates: the string an entry spells is not a command until the
 * command runs, boots its capabilities and prints something a person reads.
 */
describe('the commands the night’s exposures generate run on a fresh installation', () => {
  live(
    'runs simulate answers the durable workflow run it simulated, with its seed',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // Its input is a union of two step shapes, so it has no per-field flags: `--input` is the way its help names.
        const simulated = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['runs', 'simulate', '--input', '{"workflow":"saga","seed":1}'],
        })
        assert.isTrue(simulated.success, simulated.output)
        assert.isTrue(simulated.stdout.trim().length > 0, 'the command prints the trace, journal and outcome it simulated')
        assert.include(simulated.stdout, 'saga')
      }),
    40_000,
  )

  live(
    'watchtower runs answers the schedule’s receipts, empty table and all',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // The entry declares the `watchtower` capability, and this switches the plugin on by name first, so the command
        // is the one a person reads its `--help` for rather than a failure naming a setting.
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin: { watchtower: { enabled: true } } } }))
        const answer = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['watchtower', 'runs'] })
        assert.isTrue(answer.success, answer.output)
        assert.isTrue(answer.stdout.trim().length > 0, 'the command prints the receipts table, or the line saying no run was recorded')
      }),
    40_000,
  )
})
