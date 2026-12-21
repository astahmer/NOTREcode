import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, PlatformError } from 'effect'
import { PageUrl } from '../src/web/url-state.ts'

/**
 * The URL is the state a link carries, and it is shared state: a view that reads or writes the address bar itself
 * silently breaks shareable links, reload and Back/Forward. `url-state-views.test.ts` proves each view writes its choice
 * through `PageUrl`; this guard reads the page's sources and fails when a module bypasses it, so the rule `AGENTS.md`
 * states is enforced instead of remembered.
 */

/**
 * The modules that may touch the address bar themselves: how the page *reaches a server*, not what a view shows. A
 * link that reloads must keep `?relay=1`; a plugin's page route (`./page/*`, `page-routes.gen.ts`) reads
 * its own address, and the login link's code is stripped by the sign-in route before anything awaits.
 */
const bootModules: ReadonlyArray<string> = ['connection-choice.ts', 'entry.ts']

/** What only the typed module may do: read or write the address bar. */
const addressBar = /\b(?:history\.(?:pushState|replaceState)|location\.(?:search|assign|replace))\b/u

/**
 * What only `url-state.ts` may subscribe to: the browser's own Back and Forward signal. A view that listens for it
 * itself re-implements the window guard and the unsubscribe, and the twelve that did drifted.
 */
const backAndForward = /fromEventListener(?:<[^>]*>)?\(\s*(?:globalThis\.)?window\s*,\s*'popstate'/u

/** The one module that owns the address bar. */
const owned = (file: string): boolean => file.endsWith('url-state.ts')

const boot = (file: string): boolean => bootModules.some(module => file.replaceAll('\\', '/').endsWith(`web/${module}`))

/** The page sources: every module of the web app, the shell included. */
const sourcesOf = (directory: string): Effect.Effect<ReadonlyArray<string>, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const entries = yield* fs.readDirectory(directory)
    const found: Array<string> = []
    for (const entry of entries) {
      const full = path.join(directory, entry)
      const info = yield* fs.stat(full)
      if (info.type === 'Directory') found.push(...(yield* sourcesOf(full)))
      else if (full.endsWith('.ts')) found.push(full)
    }

    return found
  })

describe('the URL owns the page state', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('no view or shell module reads or writes the address bar directly', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(import.meta.dirname, '..')
        const offenders: Array<string> = []
        for (const file of yield* sourcesOf(path.join(root, 'src', 'web'))) {
          if (owned(file) || boot(file)) continue
          const text = yield* fs.readFileString(file)
          if (addressBar.test(text)) offenders.push(path.relative(root, file))
        }
        assert.deepStrictEqual(offenders, [], 'these modules read or write the address bar instead of calling PageUrl')
      }),
    )

    it.effect('no view subscribes to Back and Forward itself', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(import.meta.dirname, '..')
        const offenders: Array<string> = []
        for (const file of yield* sourcesOf(path.join(root, 'src', 'web'))) {
          if (owned(file)) continue
          const text = yield* fs.readFileString(file)
          if (backAndForward.test(text)) offenders.push(path.relative(root, file))
        }
        assert.deepStrictEqual(offenders, [], 'these modules listen for popstate instead of PageUrl.changes')
      }),
    )

    it.effect('the URL carries no draft, secret or transient state', () =>
      Effect.sync(() => {
        const forbidden = /draft|secret|token|hover|menu|palette|toast|modal/iu
        const named = Object.keys(PageUrl.initial).filter(name => forbidden.test(name))
        assert.deepStrictEqual(named, [], 'a URL parameter names shareable state, never a draft, a secret or a hover')
      }),
    )
  })
})
