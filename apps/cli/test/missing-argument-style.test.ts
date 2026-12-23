import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * QA 2026-11-28, 17: three commands answered the same mistake in three shapes. `notre threads show` (a hand-written command,
 * parsed by the CLI) said `Missing required argument: thread`, `notre threads archive` (generated from the operation) said
 * `notre threads archive needs <thread>`, and `notre plugins remove tracing --yes` said `tracing is not an installed plugin`
 * above a hint about built-ins.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), 30_000)

const notre = (dirs: Scratch, args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

describe('one mistake, one shape', () => {
  live('a hand-written command and a generated one report a missing argument alike', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const shown = yield* notre(dirs, ['threads', 'show'])
      const archived = yield* notre(dirs, ['threads', 'archive'])
      assert.isFalse(shown.success, shown.output)
      assert.isFalse(archived.success, archived.output)
      assert.strictEqual(shown.failure?.message, 'notre threads show needs <thread>')
      assert.strictEqual(archived.failure?.message, 'notre threads archive needs <thread>')
      assert.strictEqual(shown.failure?.code, archived.failure?.code, 'both are a missing required argument')
      assert.strictEqual(shown.exitCode, archived.exitCode)
    }),
  )

  /**
   * The help block is printed for the reader once: two handlers in `runCli`'s catch chain both print it for one missing
   * argument, so stdout held the same DESCRIPTION … USAGE … FLAGS block twice, back to back.
   */
  live('a missing argument prints its help once, then the error and hint', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const cases = [
        { args: ['threads', 'show'], message: 'notre threads show needs <thread>' },
        { args: ['plugins', 'info'], message: 'notre plugins info needs <id>' },
      ] as const
      for (const each of cases) {
        const result = yield* notre(dirs, each.args)
        const path = each.args.join(' ')
        assert.isFalse(result.success, result.output)
        assert.strictEqual(result.stdout.match(/^USAGE/gmu)?.length ?? 0, 1, `notre ${path} prints one help block: ${result.stdout}`)
        assert.strictEqual(result.failure?.message, each.message)
        assert.strictEqual(result.failure?.hint, `Run \`notre ${path} --help\` for its arguments and flags; \`notre guide commands\` lists every command.`)
        assert.strictEqual(result.exitCode, 2, `notre ${path} exits 2`)
      }
    }),
  )

  live('a built-in that cannot be removed says so, instead of "not an installed plugin" plus a hint about built-ins', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const removed = yield* notre(dirs, ['plugins', 'remove', 'tracing', '--yes'])
      assert.isFalse(removed.success, removed.output)
      assert.include(removed.failure?.message ?? '', 'tracing is a built-in plugin, so it cannot be removed')
      assert.notInclude(removed.failure?.message ?? '', 'is not an installed plugin')
      assert.include(removed.failure?.hint ?? '', 'notre plugins disable tracing')
    }),
  )
})
