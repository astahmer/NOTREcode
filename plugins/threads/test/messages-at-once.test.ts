import { assert, describe, it } from '@effect/vitest'
import { Effect, Option } from 'effect'
import { messagesList } from '../src/contracts.ts'
import messagesAtOnce from '../src/web-client/messages-at-once.ts'

describe('the reads that leave at once', () => {
  it.effect('name the page of messages and the picture a person opens by their operation ids', () =>
    Effect.gen(function* () {
      const part = yield* messagesAtOnce
      assert.deepStrictEqual(Option.getOrThrow(part).readsAtOnce, [messagesList.id, 'fs.readImage'])
    }).pipe(Effect.scoped),
  )
})
