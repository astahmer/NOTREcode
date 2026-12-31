import { assert, describe, it } from '@effect/vitest'
import { Option, Schema } from 'effect'
import { webBuiltin } from '../src/builtin.ts'

const decode = Schema.decodeUnknownOption(webBuiltin.config)

describe('web.hiddenParts', () => {
  it('hides nothing until somebody names a part, and takes only the parts the page knows', () => {
    // SAFETY: the document's schema is the JSON schema of this config, with the properties it annotates.
    const schema = Schema.toJsonSchemaDocument(webBuiltin.config).schema as {
      readonly properties: Readonly<Record<string, { readonly default?: unknown }>>
    }
    assert.deepStrictEqual(schema.properties['hiddenParts']?.default, [])
    assert.deepStrictEqual(Option.getOrThrow(decode({ hiddenParts: ['activity-rail', 'status-bar'] })), {
      hiddenParts: ['activity-rail', 'status-bar'],
    })
    assert.isTrue(Option.isNone(decode({ hiddenParts: ['logo'] })))
  })
})
