import { assert, describe, it } from '@effect/vitest'
import { Cause, Effect, Exit, Schema } from 'effect'
import { pairingTools } from '../src/paired.ts'

describe('pairingTools.list', () => {
  it.effect('fails with the server refusal message instead of a schema error', () =>
    Effect.gen(function* () {
      const refusal = Schema.decodeUnknownSync(Schema.Json)({
        _tag: 'OperationFailed',
        operationId: 'page.tools',
        error: {
          _tag: 'PageUnavailable',
          message: 'The tab and caller must use the same authenticated transport.',
          hint: 'In the intended browser tab, click Pair WebMCP and use its exact pairing id from a session with the same identity and grant.',
        },
      })
      const tools = pairingTools(() => Effect.succeed({ ok: false, body: refusal }), 'pairing')
      const exit = yield* Effect.exit(tools.list)
      assert.isTrue(Exit.isFailure(exit))
      if (Exit.isFailure(exit)) {
        const text = Cause.pretty(exit.cause)
        assert.include(text, 'The tab and caller must use the same authenticated transport.')
        assert.notInclude(text, 'Missing key')
      }
    }),
  )
})
