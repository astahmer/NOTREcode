import { Clock, Effect, Latch, Queue, Stream } from 'effect'
import { type BrowserView, type browserDrawn } from './contracts.ts'
import { firstPictures } from './pace.ts'
import { type BrowserFrame, type PictureCodec, type SidecarEvent, VideoCodec } from './protocol.ts'

/** What a viewer of a thread's browser is told: how it stands, or its newest picture. */
export type LiveView = typeof BrowserView.Type
export type Drawn = typeof browserDrawn.input.Type
type LiveState = Extract<LiveView, { readonly _tag: 'State' }>

interface Live {
  state: LiveState
  readonly viewers: Map<string, Viewer>
  /** Pictures this browser sent since it opened, and how often one was asked for that needs none before it. */
  received: number
  keys: number
  /** The last one asked for has yet to come. */
  isKeyComing: boolean
}

/** Somebody who follows the thread's browser, and how far they are with its pictures. */
interface Viewer {
  sent: number
  drawn: number
  /** How many pictures may be on their way at once; none while the browser tab is hidden. */
  size: number
  /** Whether their screen shows more than one pixel per CSS pixel. */
  sharp: boolean
  readonly codecs: ReadonlyArray<VideoCodec>
  /** They miss a picture the next ones build on, because they just came or had no room for it: they wait for one that needs none. */
  isBehind: boolean
  /** One line for both, so no picture comes after the word that the browser closed. */
  readonly told: Queue.Queue<LiveState | BrowserFrame>
  /** Which of their input calls is next; the first one to come says where they count from. */
  nextInput: number | undefined
  readonly inputPassed: Latch.Latch
}

/** How long an input call waits for one before it that is late. One that was lost is passed over then. */
const TURN_CAP = '1 second'

/** Who looks at a thread's browser, as its sidecar has to know it: the `watch` request of `protocol.ts` says what each part means. */
interface Looking {
  readonly on: boolean
  readonly sharp: boolean
  readonly codec: PictureCodec
  readonly upTo: number
  readonly keys: number
}

const roomOf = ({ size, sent, drawn }: Viewer) => size - (sent - drawn)

const nothing: LiveState = { _tag: 'State', open: false, held: false }

/**
 * The live views of the threads' browsers. A view outlives the browser it shows: a panel that opens first waits here for
 * the page, and stays when the browser closes and opens again. A thread nobody watches and that has no browser keeps none.
 */
export const makeLiveViews = ({ video }: { readonly video: boolean } = { video: true }) => {
  const views = new Map<string, Live>()

  const viewOf = (threadId: string) =>
    Effect.sync(() => {
      const known = views.get(threadId)
      if (known !== undefined) return known
      const made: Live = { state: nothing, viewers: new Map(), received: 0, keys: 0, isKeyComing: false }
      views.set(threadId, made)

      return made
    })

  const change = (threadId: string, next: (state: LiveState) => LiveState) =>
    Effect.map(viewOf(threadId), live => {
      live.state = next(live.state)
      for (const viewer of live.viewers.values()) Queue.offerUnsafe(viewer.told, live.state)
    })

  const forgetUnused = (threadId: string) =>
    Effect.sync(() => {
      const live = views.get(threadId)
      if (live !== undefined && live.viewers.size === 0 && !live.state.open) views.delete(threadId)
    })

  const lookingAt = (live: Live | undefined): Looking => {
    const looking = live === undefined ? [] : [...live.viewers.values()].filter(({ size }) => size > 0)
    const codec = video ? VideoCodec.literals.find(each => looking.every(({ codecs }) => codecs.includes(each))) : undefined

    return {
      on: looking.length > 0,
      sharp: looking.some(({ sharp }) => sharp),
      codec: codec ?? 'jpeg',
      // The fastest viewer sets the pace; a slower one skips.
      upTo: (live?.received ?? 0) + Math.max(0, ...looking.map(roomOf)),
      keys: live?.keys ?? 0,
    }
  }

  /** Changes who looks, or how far they are; `lookingChanged` runs when that changes which pictures are wanted. */
  const watching = (live: Live, lookingChanged: Effect.Effect<void>, change: () => void) =>
    Effect.suspend(() => {
      const before = lookingAt(live)
      change()
      if (!live.isKeyComing && [...live.viewers.values()].some(viewer => viewer.isBehind && viewer.size > 0 && roomOf(viewer) > 0)) {
        live.keys += 1
        live.isKeyComing = true
      }
      const after = lookingAt(live)
      const isSame =
        after.on === before.on && after.sharp === before.sharp && after.codec === before.codec && after.upTo === before.upTo && after.keys === before.keys
      return isSame ? Effect.void : lookingChanged
    })

  const deliver = (viewer: Viewer, frame: BrowserFrame) => {
    if (viewer.isBehind && !frame.key) return
    const isLate = viewer.isBehind && viewer.sent > 0
    viewer.isBehind = roomOf(viewer) <= 0
    if (viewer.isBehind) return
    viewer.sent += 1
    Queue.offerUnsafe(viewer.told, isLate ? { ...frame, held: true } : frame)
  }

  return {
    isWatched: (threadId: string) => (views.get(threadId)?.viewers.size ?? 0) > 0,
    /** Whether a picture taken now would go to somebody, and how sharp they see it. */
    looking: (threadId: string) => lookingAt(views.get(threadId)),
    isHeld: (threadId: string) => {
      const live = views.get(threadId)
      return live !== undefined && live.state.held
    },
    place: (threadId: string) => {
      const live = views.get(threadId)
      const state = live === undefined ? nothing : live.state
      return state.open && state.problem === undefined ? state.place : undefined
    },
    /** Why the thread's browser ended without anyone closing it; `undefined` while it runs, and once it is closed or opened again. */
    problem: (threadId: string) => {
      const live = views.get(threadId)
      return live === undefined ? undefined : live.state.problem
    },
    /** A new browser counts its pictures from the start, and none of them builds on those of the one before. */
    opened: (threadId: string, engine: string) =>
      Effect.flatMap(viewOf(threadId), live => {
        for (const viewer of live.viewers.values()) viewer.isBehind = true
        live.received = 0
        live.keys = 0
        live.isKeyComing = false

        return change(threadId, ({ held, place }) => ({ _tag: 'State', open: true, held, engine, ...(place === undefined ? {} : { place }) }))
      }),
    closed: (threadId: string) =>
      Effect.andThen(
        change(threadId, () => nothing),
        forgetUnused(threadId),
      ),
    /** The browser is gone and its last address stays, so the panel can offer to open it again. Nobody holds it any more. */
    broken: (threadId: string, problem: string) => change(threadId, state => (state.open ? { ...state, held: false, problem } : state)),
    hold: (threadId: string, held: boolean) => change(threadId, state => (state.open ? { ...state, held } : state)),
    tell: (threadId: string, said: Extract<SidecarEvent, { readonly event: 'place' | 'frame' }>, lookingChanged: Effect.Effect<void>) =>
      said.event === 'place'
        ? change(threadId, state => ({ ...state, place: said.place }))
        : Effect.flatMap(viewOf(threadId), live =>
            watching(live, lookingChanged, () => {
              live.received += 1
              if (said.frame.key) live.isKeyComing = false
              for (const viewer of live.viewers.values()) deliver(viewer, said.frame)
            }),
          ),
    view: (
      threadId: string,
      { name, codecs }: { readonly name: string; readonly codecs: ReadonlyArray<VideoCodec> },
      lookingChanged: Effect.Effect<void>,
    ): Stream.Stream<LiveView> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const viewer: Viewer = {
            sent: 0,
            drawn: 0,
            size: firstPictures,
            sharp: false,
            codecs,
            isBehind: true,
            told: yield* Queue.unbounded<LiveState | BrowserFrame>(),
            nextInput: undefined,
            inputPassed: Latch.makeUnsafe(false),
          }
          yield* Effect.acquireRelease(
            Effect.tap(viewOf(threadId), found =>
              watching(found, lookingChanged, () => {
                found.viewers.set(name, viewer)
                Queue.offerUnsafe(viewer.told, found.state)
              }),
            ),
            found =>
              Effect.andThen(
                // A viewer who came back under the same name has replaced this one already.
                watching(found, lookingChanged, () => {
                  if (found.viewers.get(name) === viewer) found.viewers.delete(name)
                }),
                forgetUnused(threadId),
              ),
          )
          let number = 0

          return Stream.fromEffectRepeat(
            Effect.gen(function* () {
              const next = yield* Queue.take(viewer.told)
              if ('_tag' in next) return next

              return { _tag: 'Picture' as const, ...next, number: (number += 1), sentAt: yield* Clock.currentTimeMillis }
            }),
          )
        }),
      ),
    /** How far a viewer is. One who left meanwhile has nothing to say any more. */
    drawn: (
      threadId: string,
      { name, number, size, sharp }: { readonly name: string; readonly number: number; readonly size: number; readonly sharp: boolean },
      lookingChanged: Effect.Effect<void>,
    ) =>
      Effect.suspend(() => {
        const live = views.get(threadId)
        const viewer = live?.viewers.get(name)
        // Two calls can pass each other on the way: the one about the later picture counts.
        if (live === undefined || viewer === undefined || number < viewer.drawn) return Effect.void
        return watching(live, lookingChanged, () => {
          viewer.drawn = Math.min(number, viewer.sent)
          viewer.size = size
          viewer.sharp = sharp
        })
      }),
    /**
     * Runs one input call of a viewer in its turn. They are made without waiting for each other, and guards take longer over
     * one than over another. `passed` lets the next one go: to run once this one is on its way to the browser.
     */
    inTurn: <A, E, R>(threadId: string, name: string, number: number, use: (passed: Effect.Effect<void>) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.suspend(() => {
        const viewer = views.get(threadId)?.viewers.get(name)
        if (viewer === undefined) return use(Effect.void)
        const { inputPassed } = viewer
        const turn: Effect.Effect<void> = Effect.suspend(() =>
          viewer.nextInput === undefined || number <= viewer.nextInput
            ? Effect.void
            : Effect.andThen(Effect.andThen(inputPassed.close, inputPassed.await), turn),
        )
        const passed = Effect.suspend(() => {
          viewer.nextInput = Math.max(viewer.nextInput ?? 0, number + 1)
          return Effect.asVoid(inputPassed.open)
        })
        const begin = Effect.sync(() => {
          viewer.nextInput = Math.max(viewer.nextInput ?? 0, number)
        })

        return turn.pipe(Effect.timeoutOption(TURN_CAP), Effect.andThen(begin), Effect.andThen(use(passed)), Effect.ensuring(passed))
      }),
  }
}
