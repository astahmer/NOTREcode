import type { KernelClient } from '@notrecode/web-plugin/client'
import { PageStateOn, type PageStatePort, PageStateSet, type PageStateValues } from '@notrecode/web-plugin/sandboxed-page'
import { openSharedPanel } from '@notrecode/web-plugin/shared-panel'
import { type Cause, Effect, Equal, Fiber, Match, Option, Queue, Schema, type Scope, Stream, SubscriptionRef } from 'effect'

/** What connects `notre.state` in the frames of one page to the shared panel that keeps its values. */
interface PagePort {
  readonly port: PageStatePort
  /** The one line to show under the page, null while there is nothing to tell. */
  readonly notice: Stream.Stream<string | null>
}

interface Frame {
  readonly post: (message: PageStateValues) => void
  /** False once it is detached: then nothing is posted to it any more. */
  live: boolean
  /** It got its first values. */
  answered: boolean
  /** The last set of this frame that was handled. */
  seen: number
  /** What the frame was last sent, by key. Keys are written by an agent, so never a plain object. */
  known: Map<string, Schema.Json | undefined>
  /** Per key, the post that first showed a change the frame did not make itself. */
  changed: Map<string, number>
  /** The number of the last values message posted to this frame. */
  posts: number
}

type Job =
  | { readonly _tag: 'Asked'; readonly frame: Frame }
  | { readonly _tag: 'Set'; readonly frame: Frame; readonly set: PageStateSet }
  | { readonly _tag: 'Changed' }
  | { readonly _tag: 'Scripts'; readonly run: boolean }

const withoutScripts = 'Changes on this page are not saved: its scripts could not run here. Reload the page to try again.'
const notKept = 'Changes on this page are not saved: the thread does not know it as a page that keeps them. Ask the agent to store it again.'

const decodeOn = Schema.decodeUnknownOption(PageStateOn)
const decodeSet = Schema.decodeUnknownOption(PageStateSet)

/**
 * Opens the shared panel of a stored page for the frames that draw it. The panel is named by the arguments alone: what a
 * frame sends is written by an agent, and can choose a key and a value, never another page.
 */
export const openPagePort = Effect.fnUntraced(function* (at: {
  readonly thread: string
  readonly artifact: string
}): Effect.fn.Return<PagePort, never, KernelClient | Scope.Scope> {
  const panel = yield* openSharedPanel({ thread: at.thread, kind: 'page', id: at.artifact })
  // One queue for all frames, so what the inline frame set is in the panel before the full screen frame is answered.
  const jobs = yield* Queue.unbounded<Job, Cause.Done>()
  const scriptsRun = yield* SubscriptionRef.make(true)
  const asked = new Set<Frame>()

  const differences = (known: Map<string, Schema.Json | undefined>, values: Readonly<Record<string, Schema.Json>>) => {
    const keys = new Set([...known.keys(), ...Object.keys(values)])
    const changed: Array<string> = []
    for (const key of keys) if (!Equal.equals(known.get(key), values[key])) changed.push(key)
    return changed
  }

  // The values are read at every post: an element of the stream may be older than a set just handled, and sent beside
  // the count of that set it would make a tick jump back.
  const post = (frames: Iterable<Frame>) =>
    Effect.map(Stream.runHead(panel.values), now => {
      // Before that there is nothing to answer with, and the change to `loaded` posts to everybody who asked.
      if (Option.isNone(now) || !now.value.loaded) return
      const values = now.value.values
      for (const frame of frames) {
        if (!frame.live) continue
        frame.answered = true
        const number = frame.posts + 1
        for (const key of differences(frame.known, values)) frame.changed.set(key, number)
        frame.posts = number
        frame.known = new Map(Object.entries(values))
        frame.post({ type: 'notre.state-values', post: number, seen: frame.seen, values })
      }
    })

  const handle = (job: Job): Effect.Effect<void> =>
    Match.valueTags(job, {
      Asked: ({ frame }) => {
        if (frame.live) asked.add(frame)
        return post([frame])
      },
      Set: ({ frame, set }) => {
        if (set.n <= frame.seen) return Effect.void
        return Effect.gen(function* () {
          const now = yield* Stream.runHead(panel.values)
          if (Option.isSome(now) && now.value.loaded) {
            const next = frame.posts + 1
            for (const key of differences(frame.known, now.value.values)) frame.changed.set(key, next)
          }
          const changedAt = frame.changed.get(set.key)
          const stale = !set.pressed && changedAt !== undefined && changedAt > set.at
          if (!stale) {
            yield* panel.set(set.key, set.value, { pressed: set.pressed })
            frame.known.set(set.key, set.value)
            frame.changed.delete(set.key)
          }
          frame.seen = set.n
          yield* post([frame])
        })
      },
      Changed: () => post(asked),
      Scripts: ({ run }) => SubscriptionRef.set(scriptsRun, run),
    })

  yield* panel.values.pipe(
    Stream.runForEach(() => Queue.offer(jobs, { _tag: 'Changed' })),
    Effect.forkScoped,
  )
  const handling = yield* Stream.fromQueue(jobs).pipe(Stream.runForEach(handle), Effect.forkScoped)
  // Added last, so it runs first: what the frames sent is given to the panel before this view of it closes, and the
  // panel saves it afterwards.
  yield* Effect.addFinalizer(() => Effect.andThen(Queue.end(jobs), Fiber.await(handling)))

  return {
    // Called from event listeners, so these only put something into the queue.
    port: {
      attach: send => {
        const frame: Frame = { post: send, live: true, answered: false, seen: 0, known: new Map(), changed: new Map(), posts: 0 }
        Queue.offerUnsafe(jobs, { _tag: 'Scripts', run: true })
        return {
          receive: data => {
            if (Option.isSome(decodeOn(data))) {
              Queue.offerUnsafe(jobs, { _tag: 'Asked', frame })
              return
            }
            const set = decodeSet(data)
            // A page that has no values yet cannot know what it changes.
            if (Option.isSome(set) && frame.answered) Queue.offerUnsafe(jobs, { _tag: 'Set', frame, set: set.value })
          },
          detach: () => {
            frame.live = false
            asked.delete(frame)
          },
        }
      },
      withoutScripts: () => {
        Queue.offerUnsafe(jobs, { _tag: 'Scripts', run: false })
      },
    },
    notice: panel.notice.pipe(
      Stream.zipLatestWith(SubscriptionRef.changes(scriptsRun), (notice, run) => {
        if (!run) return withoutScripts
        return notice?.kind === 'not-kept' ? notKept : (notice?.text ?? null)
      }),
      Stream.changesWith((one, two) => one === two),
    ),
  }
})
