import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect } from 'effect'
import { pairedServersPlugin } from '../src/plugin.ts'
import { serversSuggest } from '../src/contracts.ts'

/**
 * `servers.suggest`: the machines Add a machine… offers before anything is typed. paired-servers owns the seam and answers
 * nothing on its own; a plugin that knows machines (tailscale) wraps it and appends its own, so the dialog never names
 * where they came from.
 */
describe('servers.suggest', () => {
  it.effect('with no contributor, `servers.suggest` answers no machines and no notes', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([pairedServersPlugin()])
      assert.deepStrictEqual(yield* kernel.invoke(serversSuggest, {}), { machines: [], notes: [] })
    }),
  )

  it.effect('a contributor appends its machines and notes after what came before it', () =>
    Effect.gen(function* () {
      const contributor = definePlugin({
        id: 'suggest-fixture',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(serversSuggest).around({
            name: 'fixture',
            wrap: next => input =>
              Effect.map(next(input), answer => ({
                machines: [...answer.machines, { name: 'box-a', url: 'http://box-a.tail0000.ts.net:7340', source: 'fixture', online: true, os: 'linux' }],
                notes: [...answer.notes, { source: 'fixture', message: 'one peer hidden' }],
              })),
          }),
        ]),
      })
      const kernel = yield* makeKernel([pairedServersPlugin(), contributor])
      const answer = yield* kernel.invoke(serversSuggest, {})
      assert.deepStrictEqual(
        answer.machines.map(machine => machine.url),
        ['http://box-a.tail0000.ts.net:7340'],
      )
      assert.deepStrictEqual(answer.notes, [{ source: 'fixture', message: 'one peer hidden' }])
    }),
  )
})
