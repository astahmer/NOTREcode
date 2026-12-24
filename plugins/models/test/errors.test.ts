import { assert, describe, it } from '@effect/vitest'
import { AiError } from 'effect/ai'
import { fromAiError } from '../src/errors.ts'

/**
 * What a person sees when a model answers in a shape this version cannot read: the provider SDK's Schema error is a
 * type expression (`Expected { readonly "~effect/ai/Response/Part"?: …}`), so it never arrives as the message (QA
 * 2026-11-26, B11.8: a failed turn dumped it on the terminal).
 */
const target = { model: 'claude-sonnet-4-5', provider: 'anthropic', secrets: [], now: 1_700_000_000_000 }

const mapped = (reason: AiError.AiErrorReason) => fromAiError(new AiError.AiError({ module: 'fixture', method: 'invoke', reason }), target)

describe('a model failure reads as words', () => {
  it('an unreadable response never pastes the Schema type expression', () => {
    const error = mapped(
      new AiError.InvalidResponseError({
        description: 'Expected { readonly "~effect/ai/Response/Part"?: (readonly "~effect/ai/Response/Text" | …) }',
      }),
    )
    assert.strictEqual(error.reason, 'invalid-output')
    assert.notInclude(error.message, '~effect/ai')
    assert.notInclude(error.message, 'readonly')
    assert.include(error.message, 'cannot read')
  })

  it('an invalid output whose cause already reads as words keeps it', () => {
    const error = mapped(new AiError.InvalidOutputError({ description: 'Expected number' }))
    assert.include(error.message, 'does not match the request')
    assert.include(error.message, 'Expected number')
  })

  it('an invalid output whose cause is a type expression drops it', () => {
    const error = mapped(new AiError.InvalidOutputError({ description: 'Expected { readonly "~effect/ai/Response/Part"?: string }' }))
    assert.notInclude(error.message, 'readonly')
    assert.notInclude(error.message, 'Response/Part')
  })

  it('a 402 reads as spent quota, so routing holds the account until its reset', () => {
    const error = mapped(new AiError.UnknownError({ description: 'Payment Required', http: { response: { status: 402, headers: {} }, body: '{}' } }))
    assert.strictEqual(error.reason, 'quota')
  })

  it('a spent quota names the account and the model picker, never paid credits or a setting key', () => {
    const { hint } = mapped(new AiError.QuotaExhaustedError({}))
    assert.include(hint, 'Switch the account')
    assert.include(hint, 'Add fallback in the model picker')
    assert.notMatch(hint, /credit|models\.fallbacks/u)
  })

  it('a 429 naming spent credit reads as quota, not a rate limit', () => {
    const body = '{"object":"error","message":"You have exceeded your monthly API credit quota","type":"invalid_request_error"}'
    const error = mapped(new AiError.RateLimitError({ http: { response: { status: 429, headers: {} }, body } }))
    assert.strictEqual(error.reason, 'quota')
  })

  it('a plain 429 stays a rate limit', () => {
    const body = '{"object":"error","message":"Requests rate limit exceeded"}'
    const error = mapped(new AiError.RateLimitError({ http: { response: { status: 429, headers: {} }, body } }))
    assert.strictEqual(error.reason, 'rate-limited')
  })

  it('a tool the turn did not offer is named, with the tool to enable', () => {
    const error = mapped(new AiError.ToolNotFoundError({ toolName: 'fs_read', availableTools: ['shell_run'] }))
    assert.include(error.message, 'fs_read')
    assert.include(error.hint, 'tool')
  })
})
