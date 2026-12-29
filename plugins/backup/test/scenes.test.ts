import { assert, describe, it } from '@effect/vitest'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { Effect } from 'effect'
import { installationDatabaseSizes } from '../src/backup-contracts.ts'
import scenes from '../ui/scenes.ts'

describe('the Backup scenes', () => {
  it.effect('the populated scene decodes as an installation.databaseSizes answer, its tables largest first', () =>
    Effect.gen(function* () {
      const found = scenes.scenes.find(each => each.id === 'backup-populated')
      assert.isDefined(found)
      const kernel = yield* SceneKernel.make({ scene: found.id, fixtures: found.fixtures })
      const answer = yield* kernel.client.invoke(installationDatabaseSizes, {})
      const totals = answer.tables.map(table => table.bytes + table.indexBytes)
      assert.deepStrictEqual(
        totals,
        totals.toSorted((a, b) => b - a),
      )
      assert.isTrue(answer.tables.some(table => table.indexes.length > 1))
    }),
  )
})
