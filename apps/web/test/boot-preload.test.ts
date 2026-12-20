import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { BuiltChunk } from '../src/build.ts'
import { buildTimeout, productionBuild } from './production-build.ts'

/**
 * A cold load used to find the thread view's lazy chunks one `import()` wave at a time: the entry, then the session check,
 * then the shell's parts, then the composer, each wave a round trip after the last (eight to ten waves before the
 * composer, 150 ms each on a phone over 4G: `verification/bench/tti/README.md`). The page now names them in `index.html` as
 * `modulepreload`, so the browser fetches them beside the entry; they still run only when the shell draws them.
 */

const preloaded = (html: string) => new Set([...html.matchAll(/<link rel="modulepreload"[^>]*href="\/([^"]+)"/gu)].map(match => match[1]))

const chunkOf = (chunks: ReadonlyArray<BuiltChunk>, module: string) => chunks.find(chunk => chunk.modules.some(entry => entry.id.endsWith(module)))

/** The chunks `from` load before they run: themselves and every static import under them. */
const staticClosure = (chunks: ReadonlyArray<BuiltChunk>, from: ReadonlyArray<string>) => {
  const reached = new Set<string>()
  const reach = (fileName: string) => {
    if (reached.has(fileName)) return
    reached.add(fileName)
    for (const imported of chunks.find(chunk => chunk.fileName === fileName)?.imports ?? []) reach(imported)
  }
  for (const fileName of from) reach(fileName)
  return reached
}

describe('web boot preload', () => {
  it.effect(
    'index.html preloads the lazy chunks a load runs before the composer takes input, and they stay lazy',
    () =>
      Effect.gen(function* () {
        const files = yield* productionBuild
        const chunks = files.filter(file => file.kind === 'chunk')
        const page = files.find(file => file.fileName === 'index.html')
        assert.isDefined(page)
        const links = preloaded(page?.text ?? '')
        // What runs with the page: the entry and everything it imports statically. A preload must not add to it.
        const initial = staticClosure(
          chunks,
          chunks.filter(chunk => chunk.isEntry).map(chunk => chunk.fileName),
        )
        for (const module of ['/threads/src/ui/composer-component.ts', '/web-auth/src/web/session.ts', '/web/shell/tips-host.ts']) {
          const chunk = chunkOf(chunks, module)
          assert.isDefined(chunk, `${module} is in a chunk`)
          assert.isFalse(initial.has(chunk?.fileName ?? ''), `${module} still loads lazily, not with the page`)
          assert.isTrue(links.has(chunk?.fileName), `index.html preloads ${chunk?.fileName} (${module})`)
          for (const imported of chunk?.imports ?? [])
            assert.isTrue(links.has(imported) || initial.has(imported), `index.html preloads ${imported}, which ${module} imports`)
        }
        // What draws after the composer stays off the list, and so does a view nobody opens on load (the whiteboard's
        // editor is megabytes, the palette and its command catalog load with its first open): a cold phone would download
        // them before the composer.
        const notOnLoad = [
          '/threads/src/ui/timeline-component.ts',
          '/web/shell-actions.ts',
          '/web/ui-control/run-command.ts',
          '/web/views/palette-component.ts',
        ]
        const later = chunks.filter(chunk =>
          chunk.modules.some(entry => notOnLoad.some(module => entry.id.endsWith(module)) || entry.id.includes('/@excalidraw/')),
        )
        assert.isNotEmpty(later)
        for (const chunk of later) assert.isFalse(links.has(chunk.fileName), `${chunk.fileName} is not preloaded`)
        // A tab that pairs itself for WebMCP on load starts the page agent: its page actions wait for an agent's request.
        const reached = staticClosure(chunks, [chunkOf(chunks, '/web/page-agent-host.ts')?.fileName ?? ''])
        assert.isFalse(reached.has(chunkOf(chunks, '/web/shell-actions.ts')?.fileName ?? ''), 'the page agent host loads the page actions on first use')
      }),
    buildTimeout,
  )

  it.effect(
    'a load fetches a few boot chunks, not one per shared module',
    () =>
      Effect.gen(function* () {
        const files = yield* productionBuild
        const chunks = files.filter(file => file.kind === 'chunk')
        const page = files.find(file => file.fileName === 'index.html')
        const initial = staticClosure(
          chunks,
          chunks.filter(chunk => chunk.isEntry).map(chunk => chunk.fileName),
        )
        // 2026-12-19: 123 chunks in the entry's closure alone (74 under 2 KB, a 26 B `operation-*.js` among them) and 251
        // at boot, every one a request row; the boot group makes the closure 29 with the same bytes.
        const boot = new Set([...initial, ...preloaded(page?.text ?? '')])
        assert.isAtMost(boot.size, 40, `a load fetches ${boot.size} chunks before the composer`)
      }),
    buildTimeout,
  )
})
