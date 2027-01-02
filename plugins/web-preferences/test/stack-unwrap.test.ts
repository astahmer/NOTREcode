import { assert, describe, it } from '@effect/vitest'
import { Option, Schema } from 'effect'
import { webBuiltin } from '../src/builtin.ts'

const decode = Schema.decodeUnknownOption(webBuiltin.config)

describe('web.stackUnwrap', () => {
  it('defaults to downward and accepts downward or upward only', () => {
    assert.deepStrictEqual(Option.getOrThrow(decode({})), {})
    // SAFETY: the document's schema is the JSON schema of this config, with the properties it annotates.
    const schema = Schema.toJsonSchemaDocument(webBuiltin.config).schema as {
      readonly properties: Readonly<Record<string, { readonly default?: unknown }>>
    }
    assert.strictEqual(schema.properties['stackUnwrap']?.default, 'downward')
    assert.deepStrictEqual(Option.getOrThrow(decode({ stackUnwrap: 'downward' })), { stackUnwrap: 'downward' })
    assert.deepStrictEqual(Option.getOrThrow(decode({ stackUnwrap: 'upward' })), { stackUnwrap: 'upward' })
    assert.isTrue(Option.isNone(decode({ stackUnwrap: 'left' })))
    assert.isTrue(webBuiltin.pageSettings.includes('stackUnwrap'))
  })
})
