import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { PresetTakeBack } from '../src/take-back.ts'

describe('what puts a preset choice back', () => {
  it.effect('names the one thread it is in, and none for the default', () =>
    Effect.gen(function* () {
      const inThread = yield* PresetTakeBack.switched({ key: 'agent-presets.preset', threadId: 'thread-1', earlier: 'inherit' })
      assert.strictEqual(inThread.onlyThread, 'thread-1')
      const byDefault = yield* PresetTakeBack.switched({ key: 'agent-presets.preset', threadId: undefined, earlier: 'none' })
      assert.isUndefined(byDefault.onlyThread)
    }),
  )
})
