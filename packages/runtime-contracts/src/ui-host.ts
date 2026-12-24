import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { CallerGrant, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Context, Deferred, Effect, FileSystem, Layer, Option, Path, type Schema, Stream } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { ContextCards } from './context-cards.ts'
import { exposeTools } from './exposure.ts'
import { StatusItems } from './status-items.ts'
import { uiContextCards, uiContextCardsChanges } from './context-cards.ts'
import { uiStatusItems } from './status-items.ts'
import { ThreadBands, uiThreadBands, uiThreadBandsChanges } from './thread-bands.ts'
import { uiModule, UiModuleUnavailable, uiOperations } from './ui.ts'
import { uiContributions } from './ui-contribution.ts'
import type { UiHostOptions } from './ui-host-builtin.ts'
import { embeddedUi } from './ui-host-embedded.ts'

/**
 * The UI host: the base of `ui.contributions` (plugins append with `contributeUi`), `ui.statusItems`,
 * `ui.contextCards`, `ui.threadBands` and `ui.module`, which serves a plugin's prebuilt UI files. A plugin of its own, so the
 * contributions every surface reads stay up when the dock layout is switched off.
 */

const uiPath = /^ui\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.(js|mjs|css|html)$/
const contentTypes = { js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', html: 'text/html' } as const

const unavailable = (plugin: string, path: string, reason: string) =>
  new UiModuleUnavailable({
    message: `the UI file ${path} of plugin ${plugin} cannot be served: ${reason}`,
    hint: "Ship the file under the plugin's ui/ folder (a .js, .mjs, .css or .html path relative to the plugin), and check that the plugin is installed.",
  })

const contentTypeOf = (extension: string): (typeof contentTypes)[keyof typeof contentTypes] =>
  contentTypes[extension === 'mjs' || extension === 'css' || extension === 'html' ? extension : 'js']

/** What a built binary carries for `ui/<rest>` of a plugin; `undefined` in a source checkout, which reads the disk. */
const embeddedSource = (plugin: string, path: string): string | undefined => embeddedUi?.[`${plugin}/${path.slice('ui/'.length)}`]

/**
 * Reads a request for `ui/<rest>` of a plugin from `folder`, the folder the host serves for it: only `.js`, `.mjs`,
 * `.css`, `.html`, symlinks resolved and refused when they leave it. The embedded map answers first, so a compiled
 * `notre` serves the UI files it carries instead of failing on a folder inside its own bundle. The services are
 * captured once, so the reader runs inside any contribution.
 */
const makeUiReader = Effect.gen(function* () {
  // Optional: a host without a filesystem (a Worker, a Durable Object) still serves the embedded modules.
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem)
  const path = yield* Effect.serviceOption(Path.Path)
  const digest = Context.get(yield* Layer.build(Digest.layerWebCrypto), Digest.Digest)

  return Effect.fn('ui module read')(function* (folder: string | undefined, input: { readonly plugin: string; readonly path: string }) {
    const match = uiPath.exec(input.path)
    if (match === null || input.path.split('/').some(segment => segment === '..'))
      return yield* unavailable(input.plugin, input.path, 'only files under ui/ ending in .js, .mjs, .css or .html are served')
    const embedded = embeddedSource(input.plugin, input.path)
    if (embedded !== undefined) {
      const bytes = new TextEncoder().encode(embedded)
      return { source: embedded, sha256: yield* digest.digestHex(Digest.sha256, bytes), contentType: contentTypeOf(match[1] ?? 'js') }
    }
    if (folder === undefined) return yield* unavailable(input.plugin, input.path, 'the plugin ships no UI folder')
    if (Option.isNone(fs) || Option.isNone(path))
      return yield* unavailable(input.plugin, input.path, "this host has no filesystem, so only the plugin's embedded UI is served")
    yield* fs.value.stat(folder).pipe(Effect.mapError(() => unavailable(input.plugin, input.path, 'the plugin has no UI folder')))
    const relative = input.path.slice('ui/'.length).split('/')
    const realFolder = yield* fs.value.realPath(folder).pipe(Effect.option)
    const bytes = yield* Option.match(realFolder, {
      // The ordinary case: resolve both ends and require the file to stay under the folder.
      onSome: real =>
        Effect.gen(function* () {
          const file = yield* fs.value
            .realPath(path.value.join(real, ...relative))
            .pipe(Effect.mapError(() => unavailable(input.plugin, input.path, 'no such file')))
          if (!file.startsWith(real + path.value.sep)) return yield* unavailable(input.plugin, input.path, 'the path leaves the UI folder')

          return yield* fs.value.readFile(file).pipe(Effect.mapError(error => unavailable(input.plugin, input.path, error.message)))
        }),
      // An isolated child's permission-limited process can be refused `realPath` while `stat` and `readFile` on the same
      // tree are allowed. Walk the components and refuse any symlink, so no link can lead outside the folder.
      onNone: () =>
        Effect.gen(function* () {
          const folderLink = yield* fs.value.readLink(folder).pipe(Effect.option)
          if (Option.isSome(folderLink)) return yield* unavailable(input.plugin, input.path, 'the path leaves the UI folder')
          let file = folder
          for (const segment of relative) {
            file = path.value.join(file, segment)
            const link = yield* fs.value.readLink(file).pipe(Effect.option)
            if (Option.isSome(link)) return yield* unavailable(input.plugin, input.path, 'the path leaves the UI folder')
          }
          yield* fs.value.stat(file).pipe(Effect.mapError(() => unavailable(input.plugin, input.path, 'no such file')))

          return yield* fs.value.readFile(file).pipe(Effect.mapError(error => unavailable(input.plugin, input.path, error.message)))
        }),
    })

    return { source: new TextDecoder().decode(bytes), sha256: yield* digest.digestHex(Digest.sha256, bytes), contentType: contentTypeOf(match[1] ?? 'js') }
  })
})

/**
 * Serves a plugin's own `ui/` folder through `ui.module`, from the plugin's setup:
 * `yield* serveUiFolder({ plugin: 'hello-panel', root: path.dirname(…) })`. An `around` contribution that answers for
 * this plugin and passes every other request on, so no host config lists the folder. `root` (the plugin's folder) may be
 * `undefined` in a compiled binary: the embedded map still answers. Skipped (guarded by `whenLoaded`) when the UI host is
 * off.
 */
export const serveUiFolder = Effect.fn('ui folder serve')(function* (options: { readonly plugin: string; readonly root: string | undefined }) {
  const read = yield* makeUiReader
  const path = yield* Effect.serviceOption(Path.Path)
  const root = options.root
  const folder = root === undefined || Option.isNone(path) ? undefined : path.value.join(root, 'ui')

  return whenLoaded(
    contribute(uiModule).around({
      name: `ui-folder-${options.plugin}`,
      wrap: next => input => (input.plugin === options.plugin ? read(folder, input) : next(input)),
    }),
  )
})

/**
 * A card query that runs past the read's budget keeps running instead of being interrupted, and a read asking the same
 * caller's same query meanwhile waits on that run. A query that fills its cache only when it finishes (the Where card's
 * editor detection, the Changes card's `jj log`) then answers the next read warm instead of starting cold on each one.
 */
const shareRuns = () => {
  const running = new Map<string, Deferred.Deferred<unknown, unknown>>()

  return <E>(invoke: (operation: string, payload: Schema.Json) => Effect.Effect<unknown, E>) =>
    (operation: string, payload: Schema.Json): Effect.Effect<unknown, unknown> =>
      Effect.gen(function* () {
        const grant = yield* CallerGrant
        const key = JSON.stringify([(yield* CurrentInvocation).participant, grant === undefined ? null : [...grant].toSorted(), operation, payload])
        const known = running.get(key)
        if (known !== undefined) return known
        const done = yield* Deferred.make<unknown, unknown>()
        running.set(key, done)
        yield* Effect.forkDetach(
          invoke(operation, payload).pipe(
            Effect.exit,
            Effect.flatMap(exit => Deferred.done(done, exit)),
            Effect.ensuring(Effect.sync(() => running.delete(key))),
          ),
        )

        return done
      }).pipe(Effect.uninterruptible, Effect.flatMap(Deferred.await))
}

const uiHostOperations = [
  uiContributions,
  uiOperations,
  uiStatusItems,
  uiContextCards,
  uiContextCardsChanges,
  uiThreadBands,
  uiThreadBandsChanges,
  uiModule,
] as const

const exposures = exposeTools({
  name: 'ui-host',
  entries: [
    { _tag: 'Tool', operation: uiContributions.id, cli: { path: ['ui', 'contributions'] } },
    {
      _tag: 'Tool',
      operation: uiStatusItems.id,
      cli: { path: ['ui', 'status-items'] },
      render: { _tag: 'Text', lines: [{ each: '', lines: ['{text}'], empty: 'no status item has a text now' }] },
    },
    {
      _tag: 'Tool',
      operation: uiContextCards.id,
      cli: { path: ['ui', 'context-cards'] },
      render: {
        _tag: 'Text',
        lines: [
          {
            each: '',
            empty: 'no context card has anything to say for this thread now',
            lines: [
              '{title}[[: {summary}]][[ · {delta}]]',
              { when: '{needs}', lines: ['  needs you: {needs}'] },
              { each: 'rows', lines: ['  {label}[[ — {value}]]'] },
            ],
          },
        ],
      },
    },
    {
      _tag: 'Internal',
      operation: uiContextCardsChanges.id,
      reason: 'wakes a page’s context column when a card’s watched data changes; `notre ui context-cards` reads the cards themselves',
    },
    {
      _tag: 'Tool',
      operation: uiThreadBands.id,
      cli: { path: ['ui', 'thread-bands'], capabilities: [] },
      render: { _tag: 'Text', lines: [{ each: '', lines: ['{title}: {text} ({state})'], empty: 'no band has anything to say for this thread now' }] },
    },
    {
      _tag: 'Internal',
      operation: uiThreadBandsChanges.id,
      reason: 'wakes a page’s one line above the composer when a band’s watched data changes; `notre ui thread-bands` reads the bands themselves',
    },
    { _tag: 'Internal', operation: uiModule.id, reason: 'serves plugin UI files to a page; not a tool an agent or a person calls directly' },
    { _tag: 'Internal', operation: uiOperations.id, reason: 'serves the loaded operation ids a page reads to decide which slot items draw' },
  ],
})

export const uiHostPlugin = (options: UiHostOptions = {}) =>
  definePlugin({
    id: 'ui-host',
    version: '0.1.0',
    operations: uiHostOperations,
    setup: Effect.gen(function* () {
      const folders = options.folders ?? {}
      const read = yield* makeUiReader
      const shared = shareRuns()

      return [
        // Exposure marks apply only when the mcp plugin (tools.exposed) is loaded.
        whenLoaded(exposures),
        contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) }),
        contribute(uiOperations).impl({
          name: 'served',
          strength: 'default',
          run: () => Effect.flatMap(Kernel, kernel => Effect.map(kernel.operations, operations => ({ operations: operations.map(operation => operation.id) }))),
        }),
        // Each item's and card's query is read through the kernel by operation id, so the host knows no plugin's query.
        contribute(uiStatusItems).impl({
          name: 'status-items',
          strength: 'default',
          run: input =>
            Effect.flatMap(Kernel, kernel =>
              StatusItems.read((operation, query) => kernel.invokeEncoded(operation, query), {
                threadId: input.threadId,
                probe: input.probe === true,
                includeHidden: input.includeHidden === true,
                timeoutMillis: input.timeoutMillis,
              }),
            ),
        }),
        contribute(uiContextCards).impl({
          name: 'context-cards',
          strength: 'default',
          run: input =>
            Effect.flatMap(Kernel, kernel =>
              ContextCards.read(
                shared((operation, payload) => kernel.invokeEncoded(operation, payload)),
                {
                  threadId: input.threadId,
                  since: input.since ?? null,
                  timeoutMillis: input.timeoutMillis,
                  cards: input.cards,
                },
              ),
            ),
        }),
        contribute(uiContextCardsChanges).impl({
          name: 'context-cards',
          strength: 'default',
          run: input =>
            Stream.unwrap(
              Effect.flatMap(Kernel, kernel =>
                kernel.invokeEncoded(uiContributions.id, {}).pipe(
                  Effect.map(answer =>
                    ContextCards.changes(
                      (operation, payload) => kernel.streamEncoded(operation, payload),
                      ContextCards.of(Array.isArray(answer) ? answer : []),
                      input.threadId,
                    ),
                  ),
                  Effect.catchCause(() => Effect.succeed(Stream.empty)),
                ),
              ),
            ),
        }),
        contribute(uiThreadBands).impl({
          name: 'thread-bands',
          strength: 'default',
          run: input =>
            Effect.flatMap(Kernel, kernel =>
              ThreadBands.read(
                shared((operation, payload) => kernel.invokeEncoded(operation, payload)),
                input.threadId,
              ),
            ),
        }),
        contribute(uiThreadBandsChanges).impl({
          name: 'thread-bands',
          strength: 'default',
          run: input =>
            Stream.unwrap(
              Effect.flatMap(Kernel, kernel =>
                kernel.invokeEncoded(uiContributions.id, {}).pipe(
                  Effect.map(answer =>
                    ThreadBands.changes(
                      (operation, payload) => kernel.streamEncoded(operation, payload),
                      ThreadBands.of(Array.isArray(answer) ? answer : []),
                      input.threadId,
                    ),
                  ),
                  Effect.catchCause(() => Effect.succeed(Stream.empty)),
                ),
              ),
            ),
        }),
        contribute(uiModule).impl({ name: 'plugin-folder', strength: 'default', run: input => read(folders[input.plugin], input) }),
      ]
    }),
  })
