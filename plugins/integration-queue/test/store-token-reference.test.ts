import { SecretReference } from '@notrecode/runtime-contracts/secret-reference'
import { Cause, Exit, Schema } from 'effect'
import { assert, describe, it } from 'vitest'

import { LandingFleet } from '../src/contracts.ts'

// contracts.ts inlines runtime-contracts' SecretReference for the store token (G15 fan-in): the copy must keep the
// contract's pattern, message and `format`, so a settings form and the decoder treat it as the same reference.
const storeToken = LandingFleet.fields.leases.schema.members[1].fields.token

// The contract's JSON Schema carries only its `format`, not its pattern: the pattern and message are
// compared by what each decoder accepts and the first line of what it refuses with.
const ExportedFormat = Schema.Struct({ type: Schema.Literal('string'), allOf: Schema.Tuple([Schema.Struct({ format: Schema.String })]) })
const exportedFormat = (schema: Schema.Codec<string>) => Schema.decodeUnknownSync(ExportedFormat)(Schema.toJsonSchemaDocument(schema).schema).allOf[0].format
const verdict = (schema: Schema.Codec<string>, value: string) =>
  Exit.match(Schema.decodeUnknownExit(schema)(value), { onFailure: cause => Cause.pretty(cause).split('\n')[0], onSuccess: () => 'accepted' })

describe('the store token copy of SecretReference', () => {
  it('exports the same format', () => {
    assert.strictEqual(exportedFormat(storeToken), exportedFormat(SecretReference))
  })

  it('accepts and refuses the same values with the same message', () => {
    for (const value of ['secret:LANDING_STORE_TOKEN', 'secret:a1_B', 'secret:', 'secret:a-b', 'LANDING_STORE_TOKEN', ' secret:A'])
      assert.strictEqual(verdict(storeToken, value), verdict(SecretReference, value), value)
  })
})
