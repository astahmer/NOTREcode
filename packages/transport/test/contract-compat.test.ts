import { assert, describe, it } from '@effect/vitest'
import { type AnyOperation, defineOperation } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'
import { incompatibility } from '../src/contract-compat.ts'
import { contractOf, type OperationContract } from '../src/contracts.ts'

const Text = Schema.String

const withInput = (input: Schema.Codec<unknown, unknown>) => defineOperation({ id: 'x.do', kind: 'mutation', input, output: Schema.Struct({}) })
const withOutput = (output: Schema.Codec<unknown, unknown>) => defineOperation({ id: 'x.do', kind: 'mutation', input: Schema.Struct({}), output })

const between = (client: AnyOperation, server: AnyOperation) =>
  Effect.map(Effect.all([contractOf(client), contractOf(server)]), ([mine, served]) => incompatibility(mine, served))

/** The client writes `from`, the server reads `to`. */
const sent = (from: Schema.Codec<unknown, unknown>, to: Schema.Codec<unknown, unknown>) => between(withInput(from), withInput(to))
/** The server writes `from`, the client reads `to`. */
const answered = (from: Schema.Codec<unknown, unknown>, to: Schema.Codec<unknown, unknown>) => between(withOutput(to), withOutput(from))

interface Tree {
  readonly name: string
  readonly children: ReadonlyArray<Tree>
}
const tree = <F extends Schema.Struct.Fields>(identifier: string, extra: F) => {
  const Node: Schema.Codec<Tree> = Schema.Struct({ name: Text, ...extra, children: Schema.Array(Schema.suspend((): Schema.Codec<Tree> => Node)) }).annotate({
    identifier,
  }) as never
  return Node
}

const Added = Schema.Struct({ _tag: Schema.Literal('Added'), id: Text })
const AddedBy = Schema.Struct({ _tag: Schema.Literal('Added'), id: Text, by: Text })
const Removed = Schema.Struct({ _tag: Schema.Literal('Removed'), id: Text })

const contract = (parts: Partial<OperationContract>): OperationContract => ({ id: 'x.do', kind: 'query', fingerprint: 'f', input: {}, output: {}, ...parts })

describe('contract compatibility', () => {
  it.effect('takes a server that asks no more and answers no less', () =>
    Effect.gen(function* () {
      const base = Schema.Struct({ id: Text })
      assert.isUndefined(yield* sent(base, Schema.Struct({ id: Text, note: Schema.optionalKey(Text) })), 'a new optional input field')
      assert.isUndefined(yield* sent(base, Schema.Struct({ id: Schema.NullOr(Text) })), 'an input that takes null as well')
      assert.isUndefined(yield* sent(Schema.Literals(['a']), Schema.Literals(['a', 'b'])), 'an input that takes one more value')
      const other = Schema.Struct({ name: Text })
      assert.isUndefined(yield* sent(base, Schema.Union([other, base])), 'a new input member that cannot take the old one')
      assert.isUndefined(yield* answered(Schema.Struct({ id: Text, note: Text }), base), 'a new output field, dropped by the decoder')
      assert.isUndefined(yield* answered(Schema.Literals(['a']), Schema.Literals(['a', 'b'])), 'an output with one value less')
      assert.isUndefined(yield* answered(Schema.NullOr(Schema.Struct({ id: Text, note: Text })), Schema.NullOr(base)), 'a new field under null-or')
      assert.isUndefined(yield* answered(Schema.Union([AddedBy, Removed]), Schema.Union([Added, Removed])), 'a new field in a tagged variant')
      assert.isUndefined(yield* answered(tree('Tree', { size: Schema.Number }), tree('Tree', {})), 'a new field in a recursive type')
      assert.isUndefined(yield* answered(Schema.Json, Schema.Json))
    }),
  )

  it.effect('refuses whatever one side would misread or lose', () =>
    Effect.gen(function* () {
      const base = Schema.Struct({ id: Text })
      const refused = (reason: string | undefined, part: string, why: string) => assert.include(reason ?? 'compatible', part, why)
      refused(yield* sent(Schema.Struct({ id: Text, dryRun: Schema.optionalKey(Schema.Boolean) }), base), 'dryRun', 'the server would drop the flag silently')
      refused(yield* sent(base, Schema.Struct({ id: Text, owner: Text })), 'owner', 'a newly required input')
      const wide = Schema.Struct({ id: Text, note: Text })
      refused(yield* sent(wide, Schema.Union([base, wide])), 'another member', 'the server decodes the first member that fits, and drops the note')
      refused(yield* sent(Schema.Unknown, Schema.Union([base, Schema.Unknown])), 'another member', 'a value that may be anything, read as the narrower member')
      refused(yield* sent(Schema.Int, Schema.Union([Schema.Number, Schema.Int], { mode: 'oneOf' })), 'cannot compare', 'a value two exclusive members take')
      refused(yield* sent(base, Schema.Struct({ id: Schema.NonEmptyString })), 'limited further', 'a stricter input')
      refused(yield* sent(Schema.Struct({ id: Schema.Number }), base), 'another type', 'a changed type')
      refused(yield* answered(base, Schema.Struct({ id: Text, owner: Text })), 'owner', 'an output field the client needs')
      refused(yield* answered(Schema.Literals(['a', 'b']), Schema.Literals(['a'])), 'may hold a value', 'a value the client has never seen')
      refused(yield* answered(Schema.Union([Added, Removed]), Added), '_tag', 'a variant the client has never seen')
      refused(yield* answered(Schema.Json, base), 'it', 'anything at all, read as a struct')
      refused(yield* answered(tree('Tree', { size: Schema.Number }), tree('Tree', { size: Text })), 'it.size', 'a change inside a recursive type')
      refused(yield* answered(Schema.Record(Text, Text), Schema.Record(Text, Schema.Number)), 'it.*', 'another record value')
      refused(yield* answered(Schema.Tuple([Text]), Schema.Tuple([Text, Text])), 'limited further', 'a longer tuple')
    }),
  )

  it.effect('drops no field where nothing tells the members of a union apart', () =>
    Effect.gen(function* () {
      const File = Schema.Struct({ path: Text })
      const Range = Schema.Struct({ path: Text, line: Schema.Number })
      const Url = Schema.Struct({ url: Text })
      assert.include((yield* answered(Range, Schema.Union([File, Url]))) ?? 'compatible', 'another member', 'a range would be taken for a whole file')
      assert.isUndefined(yield* answered(File, Schema.Union([File, Url])))
    }),
  )

  it.effect('refuses another kind and an error the client has no Schema for', () =>
    Effect.gen(function* () {
      const plain = defineOperation({ id: 'x.do', kind: 'query', input: Schema.Struct({}), output: Text })
      const failing = defineOperation({ id: 'x.do', kind: 'query', input: Schema.Struct({}), output: Text, error: Schema.Struct({ message: Text }) })
      const writing = defineOperation({ id: 'x.do', kind: 'mutation', input: Schema.Struct({}), output: Text })
      assert.include((yield* between(plain, writing)) ?? '', 'is now a mutation')
      assert.include((yield* between(plain, failing)) ?? '', 'error this client does not know')
      assert.isUndefined(yield* between(failing, plain), 'an error the server stopped giving')
    }),
  )

  it.effect('refuses a server that no longer promises a repeated write is safe', () =>
    Effect.gen(function* () {
      const base = { id: 'x.do', kind: 'mutation', input: Schema.Struct({ key: Text }), output: Schema.Struct({}) } as const
      const plain = defineOperation(base)
      const idempotent = defineOperation({ ...base, idempotent: true })
      const keyed = defineOperation({ ...base, idempotencyKey: input => input.key })
      for (const [client, server] of [
        [idempotent, plain],
        [keyed, plain],
        [idempotent, keyed],
      ] as const) {
        assert.include((yield* between(client, server)) ?? 'compatible', 'after a lost connection')
        assert.notStrictEqual((yield* contractOf(client)).fingerprint, (yield* contractOf(server)).fingerprint, 'the difference is announced')
      }
      assert.isUndefined(yield* between(plain, idempotent), 'a client that never repeats it')
      assert.isUndefined(yield* between(keyed, idempotent), 'a server that needs no key')
    }),
  )

  it('fails closed on a keyword it does not know, a broken reference and a comparison without end', () => {
    const odd = { type: 'object', propertyNames: { pattern: 'a' } }
    assert.isUndefined(incompatibility(contract({ output: odd }), contract({ output: odd })), 'the same words mean the same')
    assert.include(incompatibility(contract({ output: { type: 'object' } }), contract({ output: odd })) ?? '', 'cannot compare')
    const dangling = { $ref: '#/$defs/Gone' }
    assert.include(incompatibility(contract({ output: dangling }), contract({ output: dangling })) ?? '', 'not there')
    const loop = { $ref: '#/$defs/Loop', $defs: { Loop: { $ref: '#/$defs/Loop' } } }
    assert.include(incompatibility(contract({ output: loop }), contract({ output: loop })) ?? '', 'not there')
    // Every level offers both branches twice, so an unbounded walk would take 2^40 steps.
    const levels = Object.fromEntries(
      Array.from({ length: 40 }, (_, depth) => {
        const next = { $ref: `#/$defs/L${String(depth + 1)}` }
        const pair = { type: 'object', properties: { left: next, right: next }, required: ['left', 'right'] }
        return [`L${String(depth)}`, pair]
      }),
    )
    const deep = { $ref: '#/$defs/L0', $defs: { ...levels, L40: { type: 'string' } } }
    assert.include(incompatibility(contract({ output: deep }), contract({ output: deep })) ?? '', 'too large')
  })

  it('does not let a union branch that failed vouch for a recursive type', () => {
    // `Bad` differs in its own field, so meeting it again under another branch must fail again.
    const bad = { $ref: '#/$defs/Bad' }
    const schema = (type: string, first: typeof Schema.JsonObject.Type) => ({
      $ref: '#/$defs/Root',
      $defs: {
        Bad: { type: 'object', properties: { self: { anyOf: [bad, { type: 'null' }] }, value: { type } }, required: ['self', 'value'] },
        Root: {
          type: 'object',
          properties: { first, second: bad },
          required: ['first', 'second'],
        },
      },
    })
    const served = contract({ output: schema('number', bad) })
    assert.include(incompatibility(contract({ output: schema('string', { anyOf: [bad, {}] }) }), served) ?? '', 'it.second')
  })
})
