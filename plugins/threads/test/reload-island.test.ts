import { assert, it } from '@effect/vitest'
import { ReloadIsland } from '../src/ui/reload-island.ts'
import { reloadReadingTtlMs } from '../src/ui/reload-scroll.ts'

it('retains the measured height only for the same fresh thread and viewport', () => {
  const saved = { threadId: 'a', width: 390, height: 191.5, savedAt: 100 }
  assert.equal(ReloadIsland.retained(saved, 'a', 390, 101), 191.5)
  assert.isNull(ReloadIsland.retained(saved, 'b', 390, 101))
  assert.isNull(ReloadIsland.retained(saved, 'a', 1280, 101))
  assert.isNull(ReloadIsland.retained(saved, 'a', 390, 99))
  assert.isNull(ReloadIsland.retained(saved, 'a', 390, 100 + reloadReadingTtlMs))
  for (const height of [0, -1, Infinity, NaN]) assert.isNull(ReloadIsland.retained({ ...saved, height }, 'a', 390, 101))
})
