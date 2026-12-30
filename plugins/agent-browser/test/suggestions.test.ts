import { assert, describe, it } from '@effect/vitest'
import { Suggestions } from '../src/suggestions.ts'

/** What the address bar offers for the letters typed so far, on the pages it was given: no server and no browser. */

const page = (url: string, title = '') => ({ url, title })
const urls = (typed: string, pages: ReadonlyArray<ReturnType<typeof page>>, without: ReadonlyArray<string | undefined> = []) =>
  Suggestions.fitting(pages, typed, without).map(({ url }) => url)

const app = page('http://localhost:5173/', 'Dashboard')
const docs = page('https://www.example.com/docs/install', 'Install the CLI')
const code = page('https://code.example.org/dash', 'Code')
const words = page('https://words.example.org/', 'Redashed')

describe('the pages an address bar offers', () => {
  it('lists the latest first when nothing is typed, without the page in front', () => {
    assert.deepStrictEqual(urls('', [app, docs, code], [app.url, undefined]), [docs.url, code.url])
  })

  it('puts a site that starts with the letters first, then the start of a word, then anywhere', () => {
    assert.deepStrictEqual(urls('dash', [words, code, app, page('https://dash.example.net/')]), ['https://dash.example.net/', code.url, app.url, words.url])
  })

  it.each([
    ['every word has to fit, in the title or the address', 'install example', [docs.url]],
    ['capitals do not count', 'INSTALL', [docs.url]],
    ['what the list leaves out of an address may be typed', 'https://www.example.com/docs', [docs.url]],
    ['a sign of a pattern is only a sign', 'c.de', []],
    ['nothing fits', 'zebra', []],
  ])('%s', (_, typed, wanted) => {
    assert.deepStrictEqual(urls(typed, [app, docs, code]), wanted)
  })

  it('keeps to the rows a person takes in at a glance', () => {
    const many = Array.from({ length: 40 }, (_, at) => page(`http://localhost:5173/${at}`))
    assert.lengthOf(urls('localhost', many), 6)
  })

  it.each([
    ['http://localhost:5173/', 'localhost:5173'],
    ['https://www.example.com/a/', 'example.com/a/'],
    ['https://example.com/?q=/', 'example.com/?q=/'],
  ])('reads %s as %s', (url, spoken) => {
    assert.strictEqual(Suggestions.spoken(url), spoken)
  })

  it.each([
    ['Dashboard', 'd', ['', 'D', 'ashboar', 'd', '']],
    ['localhost:5173/a', '5173/a loc', ['', 'loc', 'alhost:', '5173/a', '']],
    ['a (b) c', '(b)', ['a ', '(b)', ' c']],
    ['Dashboard', '', ['Dashboard']],
  ])('cuts %s where %s is in it', (text, typed, pieces) => {
    assert.deepStrictEqual(Suggestions.cut(text, typed), pieces)
  })
})
