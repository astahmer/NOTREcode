import { Effect } from 'effect'

/** Loads `address` in the page that is open now. */
export type Load = (address: string, entry: 'push' | 'replace') => void

const names = ['assign', 'replace', 'reload', 'href'] as const

/**
 * What the page's own `location.assign`, `replace`, `reload` and `href =` do while the scope is open: happy-dom changes
 * the address and leaves the old page in place, where a browser loads the page again. An address that differs by its
 * hash alone loads nothing, and stays happy-dom's.
 */
export const navigations = (load: Load) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const { location } = globalThis
      const own = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(location), 'href')
      const go = (to: string | URL, entry: 'push' | 'replace') => {
        const url = new URL(String(to), location.href)
        const here = new URL(location.href)
        if (url.hash !== '' && url.origin === here.origin && url.pathname === here.pathname && url.search === here.search) own?.set?.call(location, url.href)
        else load(url.href, entry)
      }
      Object.defineProperties(location, {
        assign: { configurable: true, value: (to: string | URL) => go(to, 'push') },
        replace: { configurable: true, value: (to: string | URL) => go(to, 'replace') },
        reload: { configurable: true, value: () => load(location.href, 'replace') },
        href: {
          configurable: true,
          get: () => own?.get?.call(location),
          set: (to: string) => {
            go(to, 'push')
          },
        },
      })
      return location
    }),
    location => Effect.sync(() => names.forEach(name => Reflect.deleteProperty(location, name))),
  )
