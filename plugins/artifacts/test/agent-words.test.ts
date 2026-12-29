import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { artifactsPut } from '../src/contracts.ts'

/**
 * What an agent reads about `artifacts.put`: the JSON Schema of its input as the MCP server (`plugins/mcp/src/catalog.ts`)
 * and the agent loop (`plugins/agent-loop/src/tools.ts`) make it, and the operation's description beside it.
 */
const FieldWords = Schema.Struct({ properties: Schema.Struct({ text: Schema.Struct({ description: Schema.String }) }) })

describe('the words an agent gets for artifacts.put', () => {
  it('the field `text` says how a page keeps what people set in it, and the description points to the field', () => {
    const { schema } = Schema.toJsonSchemaDocument(artifactsPut.input)
    const words = Schema.decodeUnknownSync(FieldWords)(schema).properties.text.description
    assert.include(words, 'Give it a name in its head')
    assert.include(artifactsPut.description ?? '', 'a page can keep what people set in it: see `text`')
  })
})
