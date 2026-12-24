import { pageCode } from './page-part.ts'
import { Mount } from '@effect/ui'
import { Effect, FiberHandle, Queue, Schema, Stream } from 'effect'
import { KernelClient } from './client.ts'
import type { CodeHandle } from './code-view-cm.ts'

/**
 * The one code renderer (golden rule 15): the code viewer and the Review panel draw a file's base and head with it. It
 * loads the CodeMirror chunk (`code-view-cm.ts`) on first draw, so a page that never shows code never downloads it,
 * and redraws only when the file, its texts, the layout or the folding change. The model drives it with
 * counters (`reveal`, `chunk`, `search`): a counter that grew is one request, so a redraw for another reason never
 * jumps the reader's place. `marks` are the lines that carry a comment; they change without a redraw. It reports clicks
 * as places, `c` as a comment asked for on a line, and whether the area is narrow (under 700 px, where a split cannot
 * be read and the unified layout is forced, as GitHub does on a phone). A panel whose own layout changes with that answer
 * (the code viewer docks its file tree only when wide) marks its root `data-code-view-frame`: the width measured is the
 * frame's, so docking the tree cannot flip the answer back and redraw the code in a loop.
 */

const narrowWidth = 700

const Side = Schema.Literals(['base', 'head'])

const CodeArgs = {
  path: Schema.String,
  base: Schema.NullOr(Schema.String),
  head: Schema.NullOr(Schema.String),
  layout: Schema.Literals(['split', 'unified']),
  side: Side,
  line: Schema.Int,
  reveal: Schema.Int,
  chunk: Schema.Struct({ count: Schema.Int, delta: Schema.Int }),
  search: Schema.Int,
  /** Unchanged runs fold into a bar (the Review panel); the viewer shows the whole file. */
  collapse: Schema.Boolean,
  marks: Schema.Array(Schema.Struct({ side: Side, line: Schema.Int })),
  /** The place the reader is at: its line and the word under its column are highlighted (line 0: none). */
  spot: Schema.optionalKey(Schema.Struct({ side: Side, line: Schema.Int, col: Schema.Int })),
  /** Files over this many bytes stay plain text: the code viewer's `highlightMaxBytes` setting. */
  highlightMax: Schema.Int,
}

/** `highlightMaxBytes` when nobody set it: what the page's thread could colour before the worker, kept. */
export const defaultHighlightMax = 200_000

const ViewerConfig = Schema.Struct({ settings: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Unknown })) })

/** The `code-viewer.highlightMaxBytes` setting; out of reach (no config plugin, a guest) reads as the default. */
export const readHighlightMax = Effect.gen(function* () {
  const client = yield* KernelClient
  return yield* client.invokeById('config.get', { plugin: 'code-viewer' }, { readOnly: true }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ViewerConfig)),
    Effect.map(read => {
      const value = read.settings.find(setting => setting.key === 'code-viewer.highlightMaxBytes')?.value
      return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : defaultHighlightMax
    }),
    Effect.orElseSucceed(() => defaultHighlightMax),
  )
})

export type CodeEvent =
  /** `x` and `y`: where the clicked word starts, in px from the code area's top-left corner, to anchor a card there. */
  | {
      readonly _tag: 'Placed'
      readonly side: 'base' | 'head'
      readonly line: number
      readonly col: number
      readonly x?: number
      readonly y?: number
      /** `word`: the click landed on a name; `jump`: with Cmd or Ctrl held. */
      readonly word?: boolean
      readonly jump?: boolean
    }
  | { readonly _tag: 'Narrow'; readonly narrow: boolean }
  | { readonly _tag: 'Comment'; readonly side: 'base' | 'head'; readonly line: number }

type Args = Schema.Struct<typeof CodeArgs>['Type']

const sameDoc = (a: Args, b: Args, narrowA: boolean, narrowB: boolean) =>
  a.path === b.path &&
  a.base === b.base &&
  a.head === b.head &&
  a.collapse === b.collapse &&
  a.highlightMax === b.highlightMax &&
  (narrowA ? 'unified' : a.layout) === (narrowB ? 'unified' : b.layout)

const sameMarks = (a: Args['marks'], b: Args['marks']) =>
  a.length === b.length && a.every((mark, index) => mark.side === b[index]?.side && mark.line === b[index]?.line)

const sameSpot = (a: Args['spot'], b: Args['spot']) => a?.side === b?.side && a?.line === b?.line && a?.col === b?.col

/** The element whose width decides narrow: the panel's frame when it marks one, else the code area itself. */
const frameOf = (host: HTMLElement): HTMLElement => host.closest<HTMLElement>('[data-code-view-frame]') ?? host
const isNarrow = (host: HTMLElement) => {
  const width = frameOf(host).clientWidth
  return width > 0 && width < narrowWidth
}

export const CodeView = Mount.makeStream('CodeView', { args: CodeArgs }, (host: HTMLElement, initial, changes) =>
  Stream.callback<CodeEvent>(queue =>
    Effect.gen(function* () {
      const cm = yield* pageCode(() => import('./code-view-cm.ts'))
      let args = initial
      let narrow = isNarrow(host)
      let handle: CodeHandle | null = null
      const highlight = yield* FiberHandle.makeRuntime<never, never, void>()
      const draw = () => {
        handle?.destroy()
        host.replaceChildren()
        handle = cm.mountCode(
          host,
          {
            path: args.path,
            base: args.base,
            head: args.head,
            layout: narrow ? 'unified' : args.layout,
            collapse: args.collapse,
            highlightMax: args.highlightMax,
          },
          {
            onPlace: place => Queue.offerUnsafe(queue, { _tag: 'Placed', ...place }),
            onComment: place => Queue.offerUnsafe(queue, { _tag: 'Comment', ...place }),
          },
        )
        handle.mark(args.marks)
        if (args.spot !== undefined) handle.spot(args.spot)
        if (args.line > 0) handle.revealLine(args.side, args.line)
        highlight(handle.tone)
      }
      yield* Effect.acquireRelease(Effect.sync(draw), () => Effect.sync(() => handle?.destroy()))
      Queue.offerUnsafe(queue, { _tag: 'Narrow', narrow })
      if (typeof ResizeObserver !== 'undefined') {
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const observer = new ResizeObserver(() => {
              const next = isNarrow(host)
              if (next === narrow) return
              const redraw = !sameDoc(args, args, narrow, next)
              narrow = next
              Queue.offerUnsafe(queue, { _tag: 'Narrow', narrow })
              if (redraw) draw()
            })
            observer.observe(host)
            if (frameOf(host) !== host) observer.observe(frameOf(host))
            return observer
          }),
          observer => Effect.sync(() => observer.disconnect()),
        )
      }
      yield* changes.pipe(
        Stream.runForEach(next =>
          Effect.sync(() => {
            // oxlint-disable-next-line antislop/no-passthrough-variable -- the previous args, kept before `args` moves to `next`
            const before = args
            args = next
            if (!sameDoc(before, next, narrow, narrow)) return draw()
            if (next.reveal > before.reveal && next.line > 0) handle?.revealLine(next.side, next.line)
            if (next.chunk.count > before.chunk.count) handle?.moveChunk(next.chunk.delta)
            if (next.search > before.search) handle?.openSearch()
            if (!sameMarks(before.marks, next.marks)) handle?.mark(next.marks)
            if (!sameSpot(before.spot, next.spot) && next.spot !== undefined) handle?.spot(next.spot)
          }),
        ),
        Effect.forkScoped,
      )
    }),
  ),
)
