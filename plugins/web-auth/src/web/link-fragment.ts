import { Stream } from 'effect'

const marker = '#login='

/** The tab's address and history, as `globalThis.location` and `globalThis.history` give them. */
interface Tab {
  readonly address: { readonly hash: string; readonly pathname: string; readonly search: string }
  readonly history: { readonly replaceState: (data: null, unused: string, url: string) => void }
}

/**
 * A sign-in link's fragment is a one-use credential. Read it, take it out of the URL, and only then do anything that can
 * await: nothing this page logs, keeps in history or hands to a `Referer` may carry the code.
 */
const take = (page: Tab): string => {
  if (!page.address.hash.startsWith(marker)) return ''
  const code = page.address.hash.slice(marker.length)
  page.history.replaceState(null, '', `${page.address.pathname}${page.address.search}`)
  return code
}

/**
 * The codes of the links opened in a tab already on this page: a same-document navigation (`/` to `/#login=…`) only
 * fires `hashchange`, so the page that loaded before the link never reads it at boot.
 */
const opened = (input: { readonly target: Stream.EventListener<Event>; readonly page: Tab }): Stream.Stream<string> =>
  Stream.fromEventListener<Event>(input.target, 'hashchange').pipe(
    Stream.map(() => take(input.page)),
    Stream.filter(code => code !== ''),
  )

/** The page's own tab: its address and history. */
const current = (): Tab => ({ address: globalThis.location, history: globalThis.history })

export const LoginLink = { take, opened, current }
