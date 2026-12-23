import { assert, it } from '@effect/vitest'
import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Exit, Schema } from 'effect'
import { contractFingerprint, contractManifest } from '../src/contracts.ts'
import { sha256Hex } from '../src/sha256.ts'

const Example = Schema.Struct({ at: Schema.Date, name: Schema.NonEmptyString }).annotate({ identifier: 'Example' })
const ExampleError = Schema.Struct({ message: Schema.String })
const decodeJsonObject = Schema.decodeUnknownSync(Schema.JsonObject)
const operation = defineOperation({
  id: 'example.get',
  kind: 'query',
  input: Schema.Struct({ filter: Example }),
  output: Schema.Array(Example),
  error: ExampleError,
})

it.effect('keeps the same JSON documents and wire fingerprint as Schema.toJsonSchemaDocument', () =>
  Effect.gen(function* () {
    const original = (schema: Schema.Top) => {
      const document = Schema.toJsonSchemaDocument(schema)
      const root = { $schema: 'https://json-schema.org/draft/2020-12/schema', ...document.schema }
      return decodeJsonObject(Object.keys(document.definitions).length === 0 ? root : { ...root, $defs: document.definitions })
    }
    const expected = {
      id: operation.id,
      kind: operation.kind,
      input: original(operation.input),
      output: original(operation.output),
      error: original(ExampleError),
    }
    const digest = yield* sha256Hex(JSON.stringify(expected), crypto.subtle)
    const fingerprint = digest.slice(0, 16)
    assert.deepStrictEqual((yield* contractManifest([operation])).operations, [{ ...expected, fingerprint }])
    assert.strictEqual(yield* contractFingerprint(operation), fingerprint)
  }),
)

// A call waits for its operation's fingerprint before it is sent: one that took another task went out behind whatever
// the page had queued.
it.effect("an operation's first fingerprint needs no later task once the compiler is loaded", () =>
  Effect.gen(function* () {
    yield* contractFingerprint(operation)
    const next = defineOperation({ id: 'example.next', kind: 'query', input: Example, output: Schema.String })
    const answered = Effect.runSyncExit(contractFingerprint(next))
    assert.isTrue(Exit.isSuccess(answered), 'the fingerprint waited for a later task')
  }),
)
