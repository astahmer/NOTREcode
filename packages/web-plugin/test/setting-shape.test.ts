import { describe, expect, it } from '@effect/vitest'
import { Option, Schema } from 'effect'
import { SecretReference } from '@notrecode/runtime-contracts/secret-reference'
import { SettingShape } from '../src/settings-form/shape.ts'

const { applyAt, defaultFor, getIn, isWide, issueOf, parseText, problemOf, removeAt, setIn, variantIndex, at: shapeAt, of: shapeOf } = SettingShape

/** The JSON Schema `config.schema` sends for an Effect Schema (the registry uses `toJsonSchemaDocument(...).schema`). */
const jsonOf = (schema: Schema.Top): Schema.Json =>
  Schema.decodeUnknownSync(Schema.Json)(
    JSON.parse(JSON.stringify(Schema.toJsonSchemaDocument(schema, { includeAnnotationKey: key => key === 'x-unit' }).schema)),
  )

describe('setting shapes from Effect JSON Schemas', () => {
  it('reads a record whose keys carry a pattern as a record of its value type (owner r18-img5)', () => {
    const mapping = Schema.Record(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_]+$/u)), Schema.NonEmptyString)
    expect(shapeOf(jsonOf(mapping))).toEqual({ kind: 'record', value: { kind: 'string', secret: false } })
  })

  it('marks only the fields that are secret references, not every string of a secret setting (owner r18-img4)', () => {
    // `server.tokens` is a secret setting because `token` is a reference; the participant id and the scope are plain text.
    const tokens = Schema.Array(
      Schema.Struct({
        token: SecretReference,
        participant: Schema.Struct({ id: Schema.String }),
        scope: Schema.optionalKey(Schema.Struct({ project: Schema.optionalKey(Schema.String) })),
      }),
    )
    const shape = shapeOf(jsonOf(tokens), { secret: true })
    expect(shapeAt(shape, ['0', 'token'])).toEqual({ kind: 'string', secret: true, format: 'secret-ref' })
    expect(shapeAt(shape, ['0', 'participant', 'id'])).toEqual({ kind: 'string', secret: false })
    expect(shapeAt(shape, ['0', 'scope', 'project'])).toEqual({ kind: 'string', secret: false })
    // A secret reference is one wherever it sits, even in a setting not flagged secret.
    expect(shapeOf(jsonOf(Schema.Struct({ apiKey: SecretReference })))).toMatchObject({ fields: [{ shape: { kind: 'string', secret: true } }] })
  })

  it('reads every primitive the settings use', () => {
    expect(shapeOf(jsonOf(Schema.Boolean))).toEqual({ kind: 'boolean' })
    expect(shapeOf(jsonOf(Schema.Literals(['ask', 'auto-edit'])))).toEqual({ kind: 'enum', options: ['ask', 'auto-edit'] })
    expect(shapeOf(jsonOf(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3600 }))))).toEqual({
      kind: 'number',
      integer: true,
      minimum: 1,
      maximum: 3600,
    })
    // Effect encodes a plain number as a number or "Infinity"/"NaN" strings: the form offers a finite number.
    expect(shapeOf(jsonOf(Schema.Number))).toEqual({ kind: 'number', integer: false })
    expect(shapeOf(jsonOf(Schema.String), { secret: true })).toEqual({ kind: 'string', secret: true })
  })

  it('reads the capabilities a named id must have (x-requires) from the node or its allOf', () => {
    // A plugin declares it beside `x-kind`; Effect moves both annotations into `allOf` beside the field's check.
    const annotated = Schema.String.check(Schema.isNonEmpty()).annotate({ 'x-kind': 'model', 'x-requires': ['vision'] })
    const node = Schema.decodeUnknownSync(Schema.Json)(
      JSON.parse(JSON.stringify(Schema.toJsonSchemaDocument(annotated, { includeAnnotationKey: key => key === 'x-kind' || key === 'x-requires' }).schema)),
    )
    expect(shapeOf(node)).toEqual({ kind: 'string', secret: false, names: 'model', requires: ['vision'] })
    // A requirement alone names no id to pick from: the text stays text, never a picker nobody can fill.
    expect(shapeOf({ type: 'string', 'x-requires': ['vision'] })).toEqual({ kind: 'string', secret: false })
  })

  it('keeps the x-kind a route object declares, so a control for it draws the field', () => {
    expect(
      shapeOf({
        type: 'object',
        properties: { model: { type: 'string' } },
        required: ['model'],
        'x-kind': 'title-model',
      }),
    ).toMatchObject({ kind: 'object', kindWord: 'title-model' })
  })

  it('reads the control a field falls back to (x-fallback) and the format a control draws it for', () => {
    expect(shapeOf({ type: 'string', 'x-kind': 'color', 'x-fallback': 'color-text' })).toEqual({
      kind: 'string',
      secret: false,
      names: 'color',
      fallback: 'color-text',
    })
    // Any shape keeps the `format` its Schema declares, so a plugin can contribute a control for it.
    expect(shapeOf({ type: 'array', items: { type: 'string' }, format: 'cron' })).toMatchObject({ kind: 'list', format: 'cron' })
  })

  it('reads lists, records, groups and values that may be off', () => {
    const probation = shapeOf(jsonOf(Schema.NullOr(Schema.Struct({ windowSeconds: Schema.Int, maxDefects: Schema.Int }))))
    expect(probation.kind).toBe('nullable')
    expect(probation.kind === 'nullable' && probation.inner.kind).toBe('object')
    expect(shapeAt(probation, ['windowSeconds'])).toEqual({ kind: 'number', integer: true })
    expect(shapeOf(jsonOf(Schema.Array(Schema.String)))).toEqual({ kind: 'list', item: { kind: 'string', secret: false } })
    expect(shapeOf(jsonOf(Schema.Record(Schema.String, Schema.Int)))).toEqual({ kind: 'record', value: { kind: 'number', integer: true } })
    const participant = shapeOf(
      jsonOf(Schema.Struct({ id: Schema.String, kind: Schema.Literals(['human', 'agent']), note: Schema.optionalKey(Schema.String) })),
    )
    expect(participant).toEqual({
      kind: 'object',
      fields: [
        { name: 'id', shape: { kind: 'string', secret: false }, required: true, description: '', title: '' },
        { name: 'kind', shape: { kind: 'enum', options: ['human', 'agent'] }, required: true, description: '', title: '' },
        { name: 'note', shape: { kind: 'string', secret: false }, required: false, description: '', title: '' },
      ],
    })
    expect(isWide(participant)).toBe(true)
    expect(isWide(shapeOf(jsonOf(Schema.Boolean)))).toBe(false)
  })

  it('reads lists of objects and unions', () => {
    expect(shapeOf(jsonOf(Schema.Array(Schema.Struct({ id: Schema.String }))))).toEqual({
      kind: 'list',
      item: { kind: 'object', fields: [{ name: 'id', shape: { kind: 'string', secret: false }, required: true, description: '', title: '' }] },
    })
    const provider = shapeOf(
      jsonOf(
        Schema.Union([
          Schema.Struct({ id: Schema.Literal('brave'), key: Schema.String }),
          Schema.Struct({ id: Schema.Literal('searxng'), url: Schema.String }),
        ]),
      ),
    )
    expect(provider.kind).toBe('union')
    expect(provider.kind === 'union' ? provider.tag : 'none').toBe('id')
    expect(provider.kind === 'union' ? provider.variants.map(variant => variant.label) : []).toEqual(['brave', 'searxng'])
    const mixed = shapeOf(jsonOf(Schema.Union([Schema.String, Schema.Struct({ a: Schema.Number })])))
    expect(mixed.kind).toBe('union')
    expect(mixed.kind === 'union' ? mixed.tag : 'none').toBeUndefined()
    expect(mixed.kind === 'union' ? mixed.variants.map(variant => variant.label) : []).toEqual(['Text', 'Fields'])
    expect(variantIndex(provider, { id: 'searxng', url: 'x' })).toBe(1)
    expect(variantIndex(mixed, 'hi')).toBe(0)
    expect(variantIndex(provider, 42)).toBe(-1)
    expect(SettingShape.at(provider, ['url'], { id: 'searxng', url: 'x' })).toEqual({ kind: 'string', secret: false })
    expect(defaultFor(provider)).toEqual({ id: 'brave', key: '' })
    expect(problemOf(provider, { id: 'nope' })).toContain('matches none of its kinds')
  })

  it('falls back to JSON only for shapes no control draws', () => {
    expect(shapeOf('not a schema')).toEqual({ kind: 'json' })
  })
})

describe('editing a setting value', () => {
  const shape = shapeOf(jsonOf(Schema.Struct({ windowSeconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3600 })), maxDefects: Schema.Int })))

  it('replaces a nested value, and a list item', () => {
    expect(setIn({ windowSeconds: 120, maxDefects: 3 }, ['maxDefects'], 5)).toEqual({ windowSeconds: 120, maxDefects: 5 })
    expect(setIn(['a', 'b'], ['1'], 'c')).toEqual(['a', 'c'])
    expect(setIn(null, ['a', 'b'], 1)).toEqual({ a: { b: 1 } })
    expect(getIn({ a: [{ b: 2 }] }, ['a', '0', 'b'])).toBe(2)
    expect(removeAt(['a', 'b', 'c'], '1')).toEqual(['a', 'c'])
    expect(defaultFor(shape)).toEqual({ windowSeconds: 1, maxDefects: 0 })
  })

  it('names the field path a problem comes from, and applies a value at a path', () => {
    expect(issueOf(shape, { windowSeconds: 120, maxDefects: 3 })).toBeUndefined()
    expect(issueOf(shape, { windowSeconds: 0, maxDefects: 3 })).toEqual({
      path: ['windowSeconds'],
      message: problemOf(shape, { windowSeconds: 0, maxDefects: 3 }),
    })
    const probation = shapeOf(jsonOf(Schema.NullOr(Schema.Struct({ windowSeconds: Schema.Int, maxDefects: Schema.Int }))))
    const inner = probation.kind === 'nullable' ? probation.inner : probation
    expect(applyAt({ shape: probation, root: null, path: ['$on'], value: true })).toEqual(defaultFor(inner))
    expect(applyAt({ shape: probation, root: { windowSeconds: 1, maxDefects: 2 }, path: ['$on'], value: false })).toBeNull()
    expect(applyAt({ shape, root: { windowSeconds: 120, maxDefects: 3 }, path: ['maxDefects'], value: 5 })).toEqual({
      windowSeconds: 120,
      maxDefects: 5,
    })
  })

  it('parses field text by its shape and refuses what it cannot be', () => {
    expect(parseText({ kind: 'number', integer: true }, '42')).toEqual(Option.some(42))
    expect(Option.isNone(parseText({ kind: 'number', integer: true }, 'forty'))).toBe(true)
    expect(parseText({ kind: 'enum', options: [1, 2] }, '2')).toEqual(Option.some(2))
    expect(parseText({ kind: 'nullable', inner: { kind: 'number', integer: false } }, '')).toEqual(Option.some(null))
    expect(Option.isNone(parseText({ kind: 'json' }, '{oops'))).toBe(true)
  })

  it('reads text typed into a union as the kind the field holds', () => {
    const entry = shapeOf(jsonOf(Schema.Union([Schema.String, Schema.Struct({ model: Schema.String }), Schema.Number])))
    expect(parseText(entry, 'openai/gpt', '')).toEqual(Option.some('openai/gpt'))
    expect(parseText(entry, '42', '')).toEqual(Option.some('42'))
    expect(parseText(entry, '42', 7)).toEqual(Option.some(42))
    expect(Option.isNone(parseText(entry, 'forty', 7))).toBe(true)
    expect(parseText(entry, '{"model":"a"}', { model: '' })).toEqual(Option.some({ model: 'a' }))
    expect(parseText(entry, '{"model":"a"}')).toEqual(Option.some({ model: 'a' }))
  })

  it('names the field and what to enter when a value is out of bounds or not a reference', () => {
    expect(problemOf(shape, { windowSeconds: 120, maxDefects: 3 })).toBeUndefined()
    expect(problemOf(shape, { windowSeconds: 0, maxDefects: 3 })).toBe(
      'windowSeconds must be a whole number from 1 to 3600. Enter one in that range, or Reset.',
    )
    expect(problemOf(shape, { windowSeconds: 2.5, maxDefects: 3 })).toContain('whole number')
    expect(problemOf(shape, { windowSeconds: 120 })).toBe('maxDefects is required. Fill it in, or Reset.')
    expect(problemOf({ kind: 'string', secret: true }, 'sk-live-123')).toContain('secret:ALIAS')
    expect(problemOf({ kind: 'string', secret: true }, 'secret:OPENAI')).toBeUndefined()
    expect(problemOf({ kind: 'record', value: { kind: 'number', integer: true } }, { '': 1 })).toContain('without a name')
  })

  /**
   * Owner round 18 (img2): Settings › Decisions drew Sample rate as an empty box with no bounds, default or unit. A nested
   * number field carries its default (drawn as the empty field's placeholder) and the unit its Schema names (`x-unit`).
   */
  it('reads the default and the unit of a nested number field', () => {
    const schema = jsonOf(
      Schema.Struct({
        samplePercent: Schema.optionalKey(
          Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })).annotate({ description: 'Share kept.', default: 100, 'x-unit': '%' }),
        ),
      }),
    )
    expect(shapeOf(schema)).toEqual({
      kind: 'object',
      fields: [
        {
          name: 'samplePercent',
          shape: { kind: 'number', integer: false, minimum: 0, maximum: 100, unit: '%' },
          required: false,
          description: 'Share kept.',
          title: '',
          default: 100,
        },
      ],
    })
  })
})
