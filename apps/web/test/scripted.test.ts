import { assert, describe, it } from '@effect/vitest'
import { ScriptFile } from '@notrecode/models/settings'
import { Schema } from 'effect'
import { scriptedTurns } from './scripted.ts'

describe('scriptedTurns', () => {
  it('writes the turns as the JSON array the scripted model reads back unchanged', () => {
    const turns = [
      { text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'note' } }] },
      { text: ['Spent.'], usage: { inputTokens: 40_000, outputTokens: 2_000 } },
    ]
    const script = scriptedTurns(turns)

    assert.strictEqual(script, JSON.stringify(turns))
    assert.deepStrictEqual(Schema.decodeUnknownSync(Schema.fromJsonString(ScriptFile))(script), turns)
  })

  it('writes no turn as an empty script, the model that never answers', () => {
    assert.strictEqual(scriptedTurns([]), '[]')
  })
})
