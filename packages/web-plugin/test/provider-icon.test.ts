import { assert, describe, it } from '@effect/vitest'
import { BrandMarks } from '../src/provider-icon.ts'

const brandOf = BrandMarks.of

/**
 * One brand set for every place a provider shows its mark (Add account, the accounts panel, the status bar meters, the
 * model picker): DSH's `ProviderGlyph` marks in DSH's colours (owner round 18, r18-img8), so the same account never
 * draws two different logos on one page.
 */
describe('the provider brand marks', () => {
  it('names one brand for an account kind, an API provider and a model id that mean the same maker', () => {
    assert.strictEqual(brandOf({ kind: 'claude' }), 'claude')
    assert.strictEqual(brandOf({ kind: 'api', provider: 'anthropic' }), 'claude')
    assert.strictEqual(brandOf({ model: 'anthropic/claude-sonnet-4-5' }), 'claude')
    assert.strictEqual(brandOf({ model: 'opencode-go/deepseek-v4.1-flash' }), 'opencode')
    assert.strictEqual(brandOf({ provider: 'opencode-go', model: 'opencode-go/deepseek-v4.1-flash' }), 'opencode')
    assert.strictEqual(brandOf({ agent: 'claude-code' }), 'claude')
    assert.strictEqual(brandOf({ kind: 'codex' }), 'codex')
    assert.strictEqual(brandOf({ model: 'openai/gpt-5' }), 'codex')
    assert.strictEqual(brandOf({ kind: 'opencode' }), 'opencode')
    assert.strictEqual(brandOf({ provider: 'opencode-go' }), 'opencode')
    assert.strictEqual(brandOf({ kind: 'copilot' }), 'copilot')
    assert.strictEqual(brandOf({ kind: 'vibe' }), 'vibe')
    assert.strictEqual(brandOf({ provider: 'mistral' }), 'mistral')
    assert.strictEqual(brandOf({ model: 'gemini-3-pro' }), 'google')
    assert.strictEqual(brandOf({ provider: 'deepseek' }), 'deepseek')
    assert.strictEqual(brandOf({ provider: 'openrouter' }), 'openrouter')
  })

  it('falls back to a key for an API key it has no mark for, and to nothing for an unknown model', () => {
    assert.strictEqual(brandOf({ kind: 'api', provider: 'acme' }), 'key')
    assert.isNull(brandOf({ model: 'acme/one', provider: 'acme' }))
  })

  it('names both brands of a route whose provider serves another maker, and one when they agree', () => {
    assert.deepStrictEqual(BrandMarks.routeOf('opencode-go/deepseek-v4.1-flash'), ['opencode', 'deepseek'])
    assert.deepStrictEqual(BrandMarks.routeOf('mistral/deepseek-v4'), ['mistral', 'deepseek'])
    assert.deepStrictEqual(BrandMarks.routeOf('anthropic/claude-sonnet-4-5'), [])
    assert.deepStrictEqual(BrandMarks.routeOf('scripted/default'), [])
    assert.deepStrictEqual(BrandMarks.routeOf('deepseek-v4'), [])
  })

  it('draws each brand with its own mark', () => {
    const classes = Object.values(BrandMarks.classes)
    assert.strictEqual(new Set(classes).size, classes.length, 'two brands draw one mark')
  })
})
