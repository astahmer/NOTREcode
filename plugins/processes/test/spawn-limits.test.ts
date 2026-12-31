import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect } from 'effect'
import { processesGuardAcquire, processesGuardRelease, processesLimits, processesStart } from '../src/contracts.ts'
import { processesPlugin } from '../src/index.ts'
import { type CommandLimit, SpawnLimits } from '../src/limits.ts'
import { installation } from './harness.ts'

const withKernel = (limits: ReadonlyArray<CommandLimit>) =>
  Effect.gen(function* () {
    const { home, fs, path } = yield* installation
    const kernel = yield* makeKernel([processesPlugin({ home, limits })]).pipe(Effect.provide(NodeServices.layer))

    return { kernel, home, fs, path }
  })

describe('spawn limits', () => {
  it('resolves defaults and matches a program path, a script path and leading words', () => {
    const resolved = SpawnLimits.resolve([
      { command: 'tsrs', max: 1 },
      { command: 'vitest', max: 1, mode: 'queue', waitMs: 250 },
      { command: 'pnpm install', max: 1 },
    ])
    assert.deepStrictEqual(
      resolved.map(limit => [limit.command, limit.mode, limit.waitMs]),
      [
        ['tsrs', 'refuse', 60_000],
        ['vitest', 'queue', 250],
        ['pnpm install', 'refuse', 60_000],
      ],
    )
    assert.strictEqual(SpawnLimits.match('/Users/me/.local/bin/tsrs --lsp --stdio', resolved)?.command, 'tsrs')
    assert.strictEqual(SpawnLimits.match('node /repo/node_modules/vitest/vitest.mjs run plugins/x', resolved)?.command, 'vitest')
    assert.strictEqual(SpawnLimits.match("/bin/sh -c 'pnpm install --frozen-lockfile'", resolved)?.command, 'pnpm install')
    assert.strictEqual(SpawnLimits.match('pnpm exec vitest run', resolved)?.command, 'vitest')
    assert.isUndefined(SpawnLimits.match('pnpm run build', resolved))
    assert.isFalse(SpawnLimits.commandMatches('tsrsx --lsp', 'tsrs'))
  })

  it.live('refuses a spawn over the limit with the limit, count and a way out, and releases the slot for the next one', () =>
    withKernel([{ command: 'tsrs', max: 1 }]).pipe(
      Effect.flatMap(({ kernel }) =>
        Effect.gen(function* () {
          const configured = yield* kernel.invoke(processesLimits, {})
          assert.deepStrictEqual(configured.limits, [{ command: 'tsrs', max: 1, mode: 'refuse', waitMs: 60_000 }])
          const first = yield* kernel.invoke(processesGuardAcquire, { command: '/opt/bin/tsrs --lsp' })
          assert.strictEqual(first._tag, 'Granted')
          if (first._tag !== 'Granted') return
          assert.isFalse(first.reused)
          assert.strictEqual(first.running, 1)

          const refused = yield* kernel.invoke(processesGuardAcquire, { command: 'tsrs --lsp --stdio' })
          assert.strictEqual(refused._tag, 'Refused')
          if (refused._tag !== 'Refused') return
          assert.strictEqual(refused.reason, 'limit')
          assert.strictEqual(refused.running, 1)
          assert.include(refused.message, 'tsrs is limited to 1 at a time and 1 already run')
          assert.include(refused.hint, 'notre machine end-surplus')

          assert.deepStrictEqual(yield* kernel.invoke(processesGuardRelease, { ticket: first.ticket }), { released: true })
          assert.deepStrictEqual(yield* kernel.invoke(processesGuardRelease, { ticket: first.ticket }), { released: false })
          const next = yield* kernel.invoke(processesGuardAcquire, { command: 'tsrs --lsp' })
          assert.strictEqual(next._tag, 'Granted')
        }),
      ),
    ),
  )

  it.live('queues a spawn up to waitMs, then refuses it when no slot frees up', () =>
    withKernel([{ command: 'vitest', max: 1, mode: 'queue', waitMs: 10 }]).pipe(
      Effect.flatMap(({ kernel }) =>
        Effect.gen(function* () {
          const first = yield* kernel.invoke(processesGuardAcquire, { command: 'pnpm exec vitest run' })
          assert.strictEqual(first._tag, 'Granted')
          const waiting = yield* kernel.invoke(processesGuardAcquire, { command: 'vitest run plugins/x' })
          assert.strictEqual(waiting._tag, 'Refused')
          if (waiting._tag !== 'Refused') return
          assert.strictEqual(waiting.reason, 'wait-timeout')
          assert.include(waiting.message, 'none freed up within 10 ms')
          if (first._tag === 'Granted') yield* kernel.invoke(processesGuardRelease, { ticket: first.ticket })
          const next = yield* kernel.invoke(processesGuardAcquire, { command: 'vitest run plugins/x' })
          assert.strictEqual(next._tag, 'Granted')
        }),
      ),
    ),
  )

  it.live('refuses processes.start before spawning a supervisor when the command is over its limit', () =>
    withKernel([{ command: 'tsrs', max: 1 }]).pipe(
      Effect.flatMap(({ kernel, home, fs, path }) =>
        Effect.gen(function* () {
          const held = yield* kernel.invoke(processesGuardAcquire, { command: 'tsrs --lsp' })
          assert.strictEqual(held._tag, 'Granted')
          const refused = yield* Effect.flip(kernel.invoke(processesStart, { name: 'tsrs-2', command: 'tsrs --lsp --stdio', cwd: home }))
          assert.strictEqual(refused._tag, 'ProcessLimitReached')
          if (refused._tag !== 'ProcessLimitReached') return
          assert.include(refused.message, 'tsrs is limited to 1 at a time')
          assert.include(refused.hint, 'notre machine end-surplus')
          assert.isFalse(yield* fs.exists(path.join(home, 'processes', 'supervisor.json')))
        }),
      ),
    ),
  )
})
