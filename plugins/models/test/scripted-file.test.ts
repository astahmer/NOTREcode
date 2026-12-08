import { assert, describe, it } from '@effect/vitest'
import { Effect, Option, Schema } from 'effect'
import { ScriptedScript, ScriptFile, SerializedTurn } from '../src/settings.ts'

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(ScriptFile))

const isArray = Schema.is(Schema.Array(SerializedTurn))

describe('the scripted-model script file', () => {
  it('reads a bare array of turns, `match` included', () => {
    const decoded = decode('[{"text":["one"]},{"match":"^x","text":["two"]}]')
    assert.isTrue(Option.isSome(decoded))
    assert.isTrue(isArray(Option.getOrThrow(decoded)))
  })

  it('reads the object shape, which names the model', () => {
    const file = Option.getOrThrow(decode('{"turns":[{"text":["one"]}],"model":"alt"}'))
    if (isArray(file)) return assert.fail('the object shape decoded as a bare array')
    assert.strictEqual(file.model, 'alt')
    assert.strictEqual(file.turns.length, 1)
  })

  it.effect('maps only the fields a turn sets, so an omitted usage reports none', () =>
    Effect.gen(function* () {
      const turn = yield* Schema.decodeUnknownEffect(SerializedTurn)({ text: ['hi'], match: 'x' })
      assert.deepStrictEqual(ScriptedScript.toTurn(turn), { text: ['hi'] })
      assert.deepStrictEqual(ScriptedScript.toTurn({ ...turn, usage: { inputTokens: 4, outputTokens: 2 } }), {
        text: ['hi'],
        usage: { inputTokens: 4, outputTokens: 2 },
      })
    }),
  )

  it('keeps a tool call id when the script names one, and the params it was written with', () => {
    assert.deepStrictEqual(ScriptedScript.toTurn({ toolCalls: [{ id: 'call-1', name: 'bash', params: { command: 'ls' } }] }), {
      toolCalls: [{ id: 'call-1', name: 'bash', params: { command: 'ls' } }],
    })
    assert.deepStrictEqual(ScriptedScript.toTurn({ toolCalls: [{ name: 'bash', params: {} }] }), { toolCalls: [{ name: 'bash', params: {} }] })
  })
})
