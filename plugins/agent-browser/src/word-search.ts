/** `file:///…`, or an address with a password: a mistake to point out, not something to hand to a search engine. */
const refused = /^[^\s/]*:\/\/|^[^\s/@]*:[^\s/]*@/u

/** What the address bar does with words that are no address. In a search page's address `%s` stands for them, as in Chrome and Firefox. */
export const WordSearch = {
  google: 'https://www.google.com/search?q=%s',
  /** Where these words are looked up; `undefined` for an empty text and for an address this browser does not open. */
  addressOf: (typed: string, searchUrl: string) => {
    const text = typed.trim()

    return text === '' || refused.test(text) ? undefined : searchUrl.replaceAll('%s', () => encodeURIComponent(text.toWellFormed()))
  },
}
