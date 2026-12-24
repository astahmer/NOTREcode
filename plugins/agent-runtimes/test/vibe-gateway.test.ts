import { assert, describe, it } from '@effect/vitest'
import type { Schema } from 'effect'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { vibeProtocol } from '../src/index.ts'

/**
 * Shape-locked from the 2026-12-01 dogfood: a Mistral gateway failure reaches Vibe's HTTP client as an error object whose
 * `raw_status_code` is the only field naming the status the gateway failed with
 * (`{"error":{"object":"error",…,"code":"1100","raw_status_code":502}}`). Synthetic here, not a captured user log: the
 * message, the correlation ids and the HTML page below are invented.
 */
const providerErrorBody = (status: number) =>
  JSON.stringify({
    error: { object: 'error', message: 'Internal server error', type: 'unreachable_backend', param: null, code: '1100', raw_status_code: status },
  })

const transient = (status: number) =>
  `Vibe provider temporarily unavailable (HTTP ${status}); retry the turn once the provider answers, and check any effects it already ran.`

const malformedGateway =
  "Vibe's provider answered with an HTML page, not a model response, so this failure cannot be classified; inspect the preserved session with `vibe --resume <session-id>` in the turn's workspace before retrying."

const report = (json: typeof Schema.Json.Type) => vibeProtocol.report?.read(json) ?? []
const failureTextOf = (events: ReadonlyArray<ExternalEvent>) => events.flatMap(event => (event._tag === 'Failure' ? [event.message] : [])).join('|')

/** A real gateway page, with the marker that identifies it and a fake credential it would echo if the raw body leaked. */
const fakeSecret = 'sk-gateway-FAKE-0123456789'
const gatewayHtml = `<!DOCTYPE html>\n<html>\n<head><title>502 Bad Gateway</title></head>\n<body><h1>502 Bad Gateway</h1>\n<!-- ${'x'.repeat(4_000)} -->\n<p>token: ${fakeSecret}</p></body>\n</html>`

describe('vibe export.json gateway failures', () => {
  it('reports a provider-error envelope with a 5xx status as one bounded transient failure, keeping the session and the usage', () => {
    const events = report({
      schema_version: 1,
      vibe_version: '3.1.5',
      exit_code: 1,
      outcome: 'infrastructure_failure',
      session_id: 'vibe-sess-gateway',
      usage: { input_tokens: 120, output_tokens: 8, cached_input_tokens: 0 },
      cost_usd: 0.0004,
      error: { message: `API error occurred: Status 502. Body: ${providerErrorBody(502)}` },
    })
    assert.deepStrictEqual(events, [
      { _tag: 'Session', sessionId: 'vibe-sess-gateway' },
      { _tag: 'Usage', provider: 'vibe', model: null, inputTokens: 120, outputTokens: 8, cachedTokens: 0, costMicros: 400 },
      { _tag: 'Failure', message: transient(502) },
    ])
    // Bounded: neither the provider's body nor its field names survive into the message the run reasons over.
    assert.notInclude(failureTextOf(events), 'Internal server error')
    assert.notInclude(failureTextOf(events), 'raw_status_code')
  })

  it('prefers the report own structured status, so a 504 is transient and a 401 stays an auth failure', () => {
    assert.deepStrictEqual(report({ session_id: 'vibe-sess-1', error: { message: 'upstream request timed out', status_code: 504 } }), [
      { _tag: 'Session', sessionId: 'vibe-sess-1' },
      { _tag: 'Failure', message: transient(504) },
    ])
    const unauthorized = report({ error: { message: 'Unauthorized: invalid API key', status_code: 401 } })
    assert.deepStrictEqual(unauthorized, [{ _tag: 'Failure', message: 'Unauthorized: invalid API key' }])
    assert.notInclude(failureTextOf(unauthorized), 'temporarily unavailable')
  })

  it('reads a gateway that lost its routes as a provider that is away, and an unknown model as itself', () => {
    // The text Vibe 3.2.3 kept of the 404s of 2026-12-22 (work item g5t9m2xw), with an invented request id.
    const body = '{\n  "message":"no Route matched with those values",\n  "request_id":"0f1e"\n}'
    const message = `API error occurred: Status 404 Content-Type "application/json; charset=utf-8". Body: ${body}`
    assert.deepStrictEqual(report({ session_id: 'vibe-sess-route', error: { message } }), [
      { _tag: 'Session', sessionId: 'vibe-sess-route' },
      { _tag: 'Failure', message: transient(404) },
    ])
    assert.strictEqual(failureTextOf(report({ error: { message, status_code: 404 } })), transient(404))
    const unknown = 'API error occurred: Status 404. Body: {"message":"Invalid model: no-such-model","type":"invalid_model","code":"1500"}'
    assert.strictEqual(failureTextOf(report({ error: { message: unknown, status_code: 404 } })), unknown)
    // The words alone, outside the gateway's own body, prove nothing.
    assert.strictEqual(failureTextOf(report({ error: { message: 'no Route matched with those values' } })), 'no Route matched with those values')
  })

  it('keeps quota and ordinary failures on their existing path, unchanged', () => {
    assert.deepStrictEqual(report({ error: { message: 'You have reached your usage limit.', code: 'usage_limit' } }), [
      { _tag: 'Failure', message: 'You have reached your usage limit.' },
    ])
    assert.deepStrictEqual(report({ error: { message: 'unknown model alias' } }), [{ _tag: 'Failure', message: 'unknown model alias' }])
  })

  it('does not claim a transient provider for a status quoted in prose', () => {
    const prose = report({ error: { message: 'the gateway answered 502 twice, then the model replied normally' } })
    assert.deepStrictEqual(prose, [{ _tag: 'Failure', message: 'the gateway answered 502 twice, then the model replied normally' }])
    // The field name alone is not the envelope: a quoted fragment has no error object around it.
    const quoted = report({ error: { message: '"raw_status_code": 502 was printed by the proxy' } })
    assert.notInclude(failureTextOf(quoted), 'temporarily unavailable')
  })

  it('reports an ambiguous HTML page as a malformed gateway, never as a retryable one', () => {
    const events = report({ session_id: 'vibe-sess-html', outcome: 'infrastructure_failure', exit_code: 1, error: { message: gatewayHtml } })
    assert.deepStrictEqual(events, [
      { _tag: 'Session', sessionId: 'vibe-sess-html' },
      { _tag: 'Failure', message: malformedGateway },
    ])
    assert.notInclude(failureTextOf(events), 'temporarily unavailable')
    assert.notInclude(failureTextOf(events), fakeSecret)
    assert.notInclude(failureTextOf(events), '<html')
  })

  it('adds no failure for a silent outcome or a malformed report, so neither reads as transient', () => {
    assert.deepStrictEqual(report({ outcome: 'terminated', exit_code: 3, session_id: 'vibe-sess-1' }), [{ _tag: 'Session', sessionId: 'vibe-sess-1' }])
    assert.deepStrictEqual(report({ error: { message: '' } }), [])
    assert.deepStrictEqual(report({ error: 'boom' }), [])
    assert.deepStrictEqual(report({ error: { message: 42 } }), [])
    assert.deepStrictEqual(report({}), [])
    // An unusable status never costs the report: the session stays, and the failure keeps its own text.
    const odd = report({ session_id: 'vibe-sess-odd', error: { message: 'x', status_code: '500' } })
    assert.deepStrictEqual(odd, [
      { _tag: 'Session', sessionId: 'vibe-sess-odd' },
      { _tag: 'Failure', message: 'x' },
    ])
    assert.notInclude(failureTextOf(odd), 'temporarily unavailable')
  })
})
