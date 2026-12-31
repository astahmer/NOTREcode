import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { followThreadPurge } from '@notrecode/runtime-contracts/thread-purge'
import { migrate } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import {
  defaultMaxSceneBytes,
  whiteboardCreate,
  whiteboardDraw,
  whiteboardExport,
  whiteboardList,
  whiteboardOpen,
  whiteboardOperations,
  whiteboardRead,
  whiteboardRemove,
  whiteboardRestore,
  whiteboardUpdate,
  WhiteboardOptions,
} from './contracts.ts'
import { renderPng, renderSvg } from './export.ts'
import { entries as catalogRows } from './exposures.ts'
import { SharedBoard } from './shared.ts'
import { makeBoards, migrations } from './store.ts'
import { boardsPanel } from './ui-metadata.ts'

/** What the preview of a thread's deletion says about the boards it holds: they stay, and move to the installation. */
interface PurgeOutput {
  readonly preview?: ReadonlyArray<{ readonly thread: string; readonly moves: ReadonlyArray<string> }>
}

const shortTitle = (title: string) => (title.length > 60 ? `${title.slice(0, 59)}…` : title)

const movesSentence = (held: ReadonlyArray<{ readonly title: string }>): ReadonlyArray<string> => {
  if (held.length === 0) return []
  const shown = held.slice(0, 3).map(board => `“${shortTitle(board.title)}”`)
  const rest = held.length - shown.length
  const names = [...shown, ...(rest > 0 ? [`${rest} more`] : [])].join(', ')
  return [
    held.length === 1
      ? `The whiteboard ${names} stays and moves to the installation, for whoever manages it.`
      : `${held.length} whiteboards, ${names}, stay and move to the installation, for whoever manages it.`,
  ]
}

/**
 * Excalidraw whiteboards over SQLite, ported from `@dshfiles/whiteboard` (MIT). Setup needs the `SqlClient` the entry
 * point provides; every verb is an operation, so agents, the CLI, MCP and the web panel call the same behavior.
 */
export const whiteboardPlugin = (options: WhiteboardOptions = {}) =>
  definePlugin({
    id: 'whiteboard',
    version: '0.1.0',
    operations: [...whiteboardOperations],
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(WhiteboardOptions)(options)
      yield* migrate({ plugin: 'whiteboard', migrations: migrations })
      const boards = yield* makeBoards({ maxSceneBytes: settings.maxSceneBytes ?? defaultMaxSceneBytes, shared: SharedBoard })

      // A board outlives its thread: deleted for good, the thread leaves its boards to the installation, and shared-panels
      // moves their drawing along (`whenThreadGoes`).
      const purge = followThreadPurge({
        plugin: 'whiteboard',
        kept: 'boards',
        operations: { purge: 'threads.delete', read: 'threads.get' },
        notes: boards.purgeNotes,
      })
      yield* purge.resume

      const impl = { name: 'sqlite', strength: 'default' } as const
      return [
        whenLoaded(exposeTools({ name: 'whiteboard-catalog', defaults: true, entries: catalogRows })),
        contribute(whiteboardList).impl({ ...impl, run: boards.list }),
        contribute(whiteboardRead).impl({ ...impl, run: boards.read }),
        contribute(whiteboardCreate).impl({ ...impl, run: boards.create }),
        contribute(whiteboardUpdate).impl({ ...impl, run: boards.update }),
        contribute(whiteboardDraw).impl({ ...impl, run: boards.draw }),
        contribute(whiteboardRemove).impl({ ...impl, run: boards.remove }),
        contribute(whiteboardRestore).impl({ ...impl, run: boards.restore }),
        contribute(whiteboardOpen).impl({ ...impl, run: SharedBoard.open(boards) }),
        ...SharedBoard.panel(boards.stored),
        purge.contribution,
        contribute(whiteboardExport).impl({
          ...impl,
          run: input =>
            Effect.gen(function* () {
              const { scene } = yield* boards.read(input)
              const rendered = renderSvg(scene)
              if (input.format === 'svg')
                return { format: 'svg' as const, mimeType: 'image/svg+xml' as const, data: rendered.svg, width: rendered.width, height: rendered.height }
              const png = yield* renderPng({ svg: rendered.svg, scale: input.scale ?? 2 })

              return { format: 'png' as const, mimeType: 'image/png' as const, ...png }
            }),
        }),
        // The deletion preview names the boards that move to the installation with their thread (`threads.delete`, finalize).
        // Selected by id, as the threads contracts are not a dependency of this plugin; a deletion itself adds nothing.
        contributeEach({
          select: operation => operation.id === 'threads.delete',
          build: () => ({
            phase: 'finalize',
            name: 'whiteboard-purge-moves',
            map: (output: PurgeOutput) =>
              Effect.gen(function* () {
                if (output.preview === undefined) return output
                const held = yield* boards.ofThreads(output.preview.map(each => each.thread))

                return {
                  ...output,
                  preview: output.preview.map(each => ({
                    ...each,
                    moves: [...each.moves, ...movesSentence(held.filter(board => board.thread === each.thread))],
                  })),
                }
              }),
          }),
        }),
        // Its panel: selected by id, not through `@notrecode/docklayout/contracts`, so a kernel without the layout plugin
        // keeps this entry and the plugin never depends on the layout package.
        contributeEach({
          select: operation => operation.id === 'ui.contributions',
          build: () => ({
            phase: 'finalize',
            name: 'ui-whiteboard',
            map: (entries: ReadonlyArray<unknown>, input: { readonly slot?: string | undefined }) =>
              Effect.succeed(input.slot === undefined ? [...entries, boardsPanel] : entries),
          }),
        }),
      ]
    }),
  })
