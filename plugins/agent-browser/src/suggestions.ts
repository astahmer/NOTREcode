import type { VisitedPage } from './contracts.ts'

/** What the address bar offers under itself: which visited pages fit the words typed so far, and which letters of them fit. */

/** Rows a person takes in at a glance, and that leave room for the page under them. */
const shownPages = 6

/** An address as the list shows it: `https://`, `www.` and the slash of a site's front page go without saying. */
const spokenAddress = (url: string) => url.replace(/^https?:\/\/(?:www\.)?/u, '').replace(/^([^/?#]*)\/$/u, '$1')

const wordsOf = (typed: string) => [
  ...new Set(
    spokenAddress(typed.trim().toLowerCase())
      .split(/\s+/u)
      .filter(word => word !== ''),
  ),
]

/** Lower is closer: the site itself, then the start of a word, then anywhere. */
const distance = (page: { readonly title: string; readonly address: string }, words: ReadonlyArray<string>) => {
  const [first = ''] = words
  if (page.address.startsWith(first)) return 0
  const starts = [page.title, page.address].some(text => text.split(/[^\p{L}\p{N}]+/u).some(word => word.startsWith(first)))

  return starts ? 1 : 2
}

/** The visited pages that hold every word typed, the closest first and then the latest; with nothing typed, the latest. */
const fittingPages = (pages: ReadonlyArray<VisitedPage>, typed: string, without: ReadonlyArray<string | undefined>) => {
  const words = wordsOf(typed)

  return pages
    .filter(page => !without.includes(page.url))
    .map(page => ({ page, lower: { title: page.title.toLowerCase(), address: spokenAddress(page.url).toLowerCase() } }))
    .filter(({ lower }) => words.every(word => lower.title.includes(word) || lower.address.includes(word)))
    .map(({ page, lower }) => ({ page, far: distance(lower, words) }))
    .toSorted((left, right) => left.far - right.far)
    .slice(0, shownPages)
    .map(({ page }) => page)
}

/** A text cut where the typed words are in it: every second piece, from the second one on, is one of them. */
const cutAtWords = (text: string, typed: string) => {
  const words = wordsOf(typed)
    .toSorted((left, right) => right.length - left.length)
    .map(word => word.replaceAll(/[$()*+./?[\\\]^{|}-]/gu, String.raw`\$&`))

  return words.length === 0 ? [text] : text.split(new RegExp(`(${words.join('|')})`, 'iu'))
}

export const Suggestions = { spoken: spokenAddress, fitting: fittingPages, cut: cutAtWords }
