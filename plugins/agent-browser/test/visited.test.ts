import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { makeVisited, pageToKeep } from '../src/visited.ts'

/** Which pages are kept for the address bar, whose they are and when they go, on a real SQLite database in memory. */

const database = Effect.provide(SqliteClient.layer({ filename: ':memory:' }))
const page = (url: string, title = '') => ({ url, title })
const showing = (url: string, { title = 'Page', loading = false } = {}) =>
  pageToKeep({
    tabs: [
      { id: '1', url: 'http://localhost:1/', title: 'Behind' },
      { id: '2', url, title },
    ],
    active: '2',
    loading,
    width: 1280,
    height: 800,
  })

describe('the pages a person saw', () => {
  it.effect('come back to that person only, the latest first and each once', () =>
    Effect.gen(function* () {
      const visited = yield* makeVisited
      for (const [person, seen] of [
        ['ana', page('http://localhost:5173/', 'App')],
        ['ana', page('https://example.com/', 'Example')],
        ['ben', page('https://other.example.com/', 'Other')],
        ['ana', page('http://localhost:5173/', 'App, renamed')],
      ] as const) {
        yield* visited.keep(person, seen)
        yield* TestClock.adjust('1 second')
      }
      assert.deepStrictEqual(yield* visited.latest('ana'), [page('http://localhost:5173/', 'App, renamed'), page('https://example.com/', 'Example')])
      yield* visited.forget('ana')
      assert.deepStrictEqual(yield* visited.latest('ana'), [])
      assert.deepStrictEqual(yield* visited.latest('ben'), [page('https://other.example.com/', 'Other')])
    }).pipe(database),
  )

  it.effect('are the latest 500: the one seen longest ago leaves first', () =>
    Effect.gen(function* () {
      const visited = yield* makeVisited
      for (let at = 0; at < 502; at += 1) {
        yield* visited.keep('ana', page(`http://localhost:5173/${at}`))
        yield* TestClock.adjust('1 second')
      }
      const kept = yield* visited.latest('ana')
      assert.deepStrictEqual([kept.length, kept[0]?.url, kept.at(-1)?.url], [500, 'http://localhost:5173/501', 'http://localhost:5173/2'])
    }).pipe(database),
  )

  it.effect('are none on a server without a database', () =>
    Effect.gen(function* () {
      const visited = yield* makeVisited
      yield* visited.keep('ana', page('http://localhost:5173/'))
      assert.deepStrictEqual(yield* visited.latest('ana'), [])
    }),
  )
})

describe('which page is kept', () => {
  it('is the tab in front, once it is there', () => {
    assert.deepStrictEqual(showing('https://example.com/guide?page=2#top', { title: ' Guide ' }), page('https://example.com/guide?page=2#top', 'Guide'))
    assert.isUndefined(showing('https://example.com/guide', { loading: true }))
    assert.isUndefined(pageToKeep(undefined))
  })

  // An address that signs someone in would do so for whoever reads the list.
  it.each([
    'about:blank',
    'chrome-error://chromewebdata/',
    'https://ana:hunter2@example.com/',
    'https://example.com/callback?code=abc&state=xyz',
    'https://example.com/reset?resetToken=abc',
    'https://example.com/#access_token=abc',
    'https://example.com/#/invite?key=abc',
    `https://example.com/${'a'.repeat(2000)}`,
  ])('is never %s', url => {
    assert.isUndefined(showing(url))
  })
})
