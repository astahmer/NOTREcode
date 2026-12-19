import { assert, describe, it } from '@effect/vitest'
import { WebTraffic, type TrafficCapture } from '../src/traffic/analyze.ts'

const frame = (options: {
  readonly atMs: number
  readonly direction: 'sent' | 'received'
  readonly payload: unknown
  readonly opcode?: number
  readonly page?: number
}) =>
  WebTraffic.classifyFrame({
    atMs: options.atMs,
    direction: options.direction,
    opcode: options.opcode ?? 1,
    payload: typeof options.payload === 'string' ? options.payload : JSON.stringify(options.payload),
    page: options.page ?? 0,
  })

const capture = (overrides: Partial<TrafficCapture> = {}): TrafficCapture => ({
  version: 1,
  startedAt: '2026-12-16T00:00:00.000Z',
  observedMs: 60_000,
  pages: 2,
  threadTabs: 1,
  hostPanel: true,
  handshakes: [{ page: 0, path: '/', status: 101, offered: 'permessage-deflate; client_max_window_bits', negotiated: 'permessage-deflate' }],
  frames: [],
  http: [],
  pageErrors: 0,
  ...overrides,
})

describe('traffic analysis', () => {
  it('counts per-operation calls, bytes, duplicates, cancels and unfilled placeholders', () => {
    const frames = [
      frame({ atMs: 0, direction: 'sent', payload: { _tag: 'Hello', token: 'secret-token', protocol: { min: 1, max: 2 }, client: { kind: 'web' } } }),
      frame({ atMs: 10, direction: 'sent', payload: { _tag: 'Invoke', id: 'r1', operation: 'threads.list', input: { limit: 200 } } }),
      frame({ atMs: 20, direction: 'received', payload: { _tag: 'Result', id: 'r1', output: { threads: [1, 2, 3], next: null, empty: [] } } }),
      frame({ atMs: 30, direction: 'sent', payload: { _tag: 'Invoke', id: 'r2', operation: 'threads.list', input: { limit: 200 } } }),
      frame({ atMs: 40, direction: 'received', payload: { _tag: 'Result', id: 'r2', output: { threads: [], next: null, empty: [] } } }),
      frame({ atMs: 50, direction: 'sent', payload: { _tag: 'Invoke', id: 'r3', operation: 'goals.get', input: { threadId: '{threadId}' } } }),
      frame({ atMs: 60, direction: 'received', payload: { _tag: 'Result', id: 'r3', output: { goal: null, events: [] } } }),
      frame({ atMs: 70, direction: 'sent', payload: { _tag: 'Invoke', id: 'r4', operation: 'threads.see', input: { thread: 't1', seq: 5 } } }),
      frame({ atMs: 80, direction: 'sent', payload: { _tag: 'Cancel', id: 'r4' } }),
      frame({ atMs: 90, direction: 'sent', payload: { _tag: 'Stream', id: 's1', operation: 'messages.watch', input: { thread: 't1' }, credit: 64 } }),
      frame({ atMs: 100, direction: 'received', payload: { _tag: 'Element', id: 's1', output: { _tag: 'Snapshot', messages: [] } } }),
      frame({ atMs: 110, direction: 'received', payload: { _tag: 'Element', id: 's1', output: { _tag: 'Delta', message: { seq: 1 } } } }),
      frame({ atMs: 120, direction: 'received', payload: { _tag: 'Complete', id: 's1' } }),
    ]
    const analysis = WebTraffic.analyze(capture({ frames }))
    const list = analysis.operations.find(row => row.operation === 'threads.list')
    assert.isDefined(list)
    assert.strictEqual(list?.calls, 2)
    assert.strictEqual(list?.inputUnique, 1)
    assert.strictEqual(list?.duplicates, 1)
    assert.strictEqual(list?.perMinute, 2)
    assert.isAbove(list?.receivedBytes ?? 0, 0)
    const goals = analysis.operations.find(row => row.operation === 'goals.get')
    assert.strictEqual(goals?.placeholders, 1)
    assert.deepStrictEqual(analysis.unfilled, [{ operation: 'goals.get', placeholders: ['{threadId}'], calls: 1 }])
    assert.strictEqual(analysis.cancels.total, 1)
    assert.strictEqual(analysis.cancels.beforeResult, 1)
    const see = analysis.operations.find(row => row.operation === 'threads.see')
    assert.strictEqual(see?.cancelsBeforeResult, 1)
    assert.strictEqual(analysis.streams.length, 1)
    assert.strictEqual(analysis.streams[0]?.elements, 2)
    assert.strictEqual(analysis.streams[0]?.completed, true)
    assert.isTrue(analysis.ws.compressionNegotiated)
    assert.include(WebTraffic.renderSummary(analysis, capture({ frames })), 'permessage-deflate: negotiated')
  })

  it('reports no compression when the handshake negotiated none and counts HTTP encodings', () => {
    const analysis = WebTraffic.analyze(
      capture({
        handshakes: [{ page: 0, path: '/', status: 101, offered: 'permessage-deflate', negotiated: null }],
        http: [
          {
            atMs: 0,
            page: 0,
            method: 'GET',
            path: '/assets/index.js',
            status: 200,
            mimeType: 'text/javascript',
            encoding: 'gzip',
            wireBytes: 1000,
            failed: false,
          },
          { atMs: 5, page: 0, method: 'GET', path: '/', status: 200, mimeType: 'text/html', encoding: 'identity', wireBytes: 4000, failed: false },
        ],
      }),
    )
    assert.isFalse(analysis.ws.compressionNegotiated)
    assert.strictEqual(analysis.http.requests, 2)
    assert.deepStrictEqual(analysis.http.byEncoding, { gzip: 1000, identity: 4000 })
    assert.include(WebTraffic.renderSummary(analysis, capture()), 'permessage-deflate: NOT negotiated')
  })
})

describe('traffic redaction', () => {
  it('keeps only operation metadata and a digest, never an input value or a Hello token', () => {
    const hello = frame({
      atMs: 0,
      direction: 'sent',
      payload: { _tag: 'Hello', token: 'very-secret-token', protocol: { min: 1, max: 2 }, client: { kind: 'web' } },
    })
    assert.notInclude(JSON.stringify(hello), 'very-secret-token')
    const invoke = frame({
      atMs: 1,
      direction: 'sent',
      payload: { _tag: 'Invoke', id: 'r1', operation: 'threads.send', input: { thread: 't1', text: 'private words' } },
    })
    const stored = JSON.stringify(invoke)
    assert.notInclude(stored, 'private words')
    assert.include(stored, 'threads.send')
    assert.isDefined(invoke.inputDigest)
    const same = frame({
      atMs: 2,
      direction: 'sent',
      payload: { _tag: 'Invoke', id: 'r2', operation: 'threads.send', input: { text: 'private words', thread: 't1' } },
    })
    assert.strictEqual(invoke.inputDigest, same.inputDigest, 'equal inputs hash the same whatever their key order')
    const binary = WebTraffic.classifyFrame({ atMs: 3, direction: 'received', opcode: 2, payload: 'AQIDBA==', page: 0 })
    assert.strictEqual(binary.opcode, 'binary')
    assert.strictEqual(binary.bytes, 4)
  })

  it('keeps an input’s shape with its paging values, so a list read past its first page shows, and no free text', () => {
    const page = frame({
      atMs: 0,
      direction: 'sent',
      payload: {
        _tag: 'Invoke',
        id: 'r1',
        operation: 'threads.list',
        input: { limit: 50, cursor: 'opaque-cursor-value', view: 'compact', roots: true, query: 'private words', ids: ['a', 'b'], filter: { by: 'me' } },
      },
    })
    assert.deepStrictEqual(page.inputShape, {
      cursor: 'string:19',
      filter: 'object',
      ids: 'array:2',
      limit: 50,
      query: 'string',
      roots: 'boolean',
      view: 'compact',
    })
    const stored = JSON.stringify(page)
    assert.notInclude(stored, 'private words')
    assert.notInclude(stored, 'opaque-cursor-value')

    const firstPage = frame({
      atMs: 1,
      direction: 'sent',
      payload: { _tag: 'Stream', id: 's2', operation: 'inbox.watch', input: { cursor: null, view: 'free text view' } },
    })
    assert.deepStrictEqual(firstPage.inputShape, { cursor: null, view: 'string' }, 'a view that is not a short token is only its kind')

    const wide = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`k${String(index).padStart(2, '0')}`, index]))
    const capped = frame({ atMs: 2, direction: 'sent', payload: { _tag: 'Invoke', id: 'r3', operation: 'x.y', input: wide } })
    assert.strictEqual(Object.keys(capped.inputShape ?? {}).length, 24, 'at most 24 keys are kept')
  })

  it('redacts a HAR: no header, cookie, query value, body or secret survives', () => {
    const har = {
      log: {
        version: '1.2',
        entries: [
          {
            startedDateTime: '2026-12-16T00:00:00.000Z',
            time: 12,
            request: {
              method: 'GET',
              url: 'http://127.0.0.1:7340/assets/index.js?token=secret-query',
              httpVersion: 'HTTP/1.1',
              headers: [{ name: 'cookie', value: 'session=secret-cookie' }],
              cookies: [{ name: 'session', value: 'secret-cookie' }],
              queryString: [{ name: 'token', value: 'secret-query' }],
              bodySize: 0,
            },
            response: {
              status: 200,
              statusText: 'OK',
              httpVersion: 'HTTP/1.1',
              headers: [
                { name: 'content-encoding', value: 'gzip' },
                { name: 'set-cookie', value: 'session=secret-cookie' },
              ],
              cookies: [],
              content: { size: 4000, mimeType: 'text/javascript', text: 'console.log("secret-body")' },
              bodySize: 1000,
            },
          },
        ],
      },
    }
    const redacted = WebTraffic.redactHar(har)
    const text = JSON.stringify(redacted)
    assert.notInclude(text, 'secret-cookie')
    assert.notInclude(text, 'secret-query')
    assert.notInclude(text, 'secret-body')
    assert.include(text, '_contentEncoding')
    assert.strictEqual(redacted.log.entries[0]?.response._contentEncoding, 'gzip')
    assert.strictEqual(redacted.log.entries[0]?.response.content.size, 4000)
    assert.include(redacted.log.entries[0]?.request.url ?? '', '?q=')
  })
})
