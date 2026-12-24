import { Component } from '@effect/ui'
import { Effect } from 'effect'
import { chunkTries, triesNow } from '@notrecode/transport/chunk-tries'
import { toasts } from './toast.ts'

/**
 * A part of the page whose code loads with its first draw. The server may be away at that moment (it restarted, the
 * network dropped), so a load that was cut off is tried again a few times with a growing pause (`chunkTries`). One that
 * still failed keeps its place: the page asks for it again when the connection is back (`PageParts.again`), and the
 * person can with Retry.
 */

type PartOptions = {
  /** Its `fallback` says that it failed and draws Retry (`HintActions.retry`); any other part says so in the page's toast. */
  readonly saysFailure?: boolean
}

/** The parts and the code whose tries are spent, each with the load that asks again. */
const failed = new Map<object, () => Promise<void>>()

const sayFailed = () =>
  toasts.show({
    message: 'A part of the page could not load.',
    action: { label: 'Retry', command: 'page.hint.run', input: { action: { _tag: 'RetryParts' } } },
  })

/** `Component.lazy` for a part of the page: the one way a view loads another component's code. */
export const pagePart = <C extends Component.Any>(name: string, load: () => Promise<C>, options: PartOptions = {}) => {
  const id = {}
  const part: Component.Lazy<Component.Props<C>, Component.Events<C>, Component.Requirements<C>, Component.Slots<C>> = Component.lazy(name, () =>
    // oxlint-disable-next-line effect-antislop/no-domain-effect-run -- `Component.lazy` takes a Promise loader: the tries leave Effect here
    Effect.runPromise(chunkTries(load)).then(
      component => {
        failed.delete(id)
        return component
      },
      (error: unknown) => {
        failed.set(id, () => part.preload())
        if (options.saysFailure !== true) sayFailed()
        throw error
      },
    ),
  )
  return part
}

/** Waits until the failed `load` is asked for again; `listening` runs once it is, so whoever asked before sees it failed. */
const askedAgain = (listening: () => void): Effect.Effect<() => void> =>
  Effect.callback(resume => {
    const id = {}
    failed.set(
      id,
      () =>
        new Promise<void>(answered => {
          failed.delete(id)
          resume(Effect.succeed(answered))
        }),
    )
    listening()
    return Effect.sync(() => failed.delete(id))
  })

/**
 * Code a command or a subscription loads on first use. It never fails: a rejected `import()` there ends the component that
 * runs it, and the shell's root has nothing above it, so the whole page went blank. Once its tries are spent the page says
 * so with Retry, and whoever needs the code waits until it is asked for again (`PageParts`).
 */
export const pageCode = <A>(load: () => Promise<A>): Effect.Effect<A> =>
  Effect.suspend(() => {
    let answered = () => {}
    const tries: Effect.Effect<A> = Effect.catch(chunkTries(load), cause =>
      Effect.gen(function* () {
        yield* Effect.logWarning('a part of the page could not load', cause)
        sayFailed()
        answered = yield* askedAgain(answered)
        return yield* tries
      }),
    )
    return Effect.ensuring(
      tries,
      Effect.sync(() => answered()),
    )
  })

/** Asks again for every part that failed, and at once for one waiting for its next try; settles when each has answered. */
const again = async (): Promise<void> => {
  triesNow()
  await Promise.all([...failed.values()].map(load => load()))
}

/** What Retry does: the page says it is trying, and says so when a part still does not load. */
const retry = Effect.gen(function* () {
  if (failed.size === 0) return yield* Effect.promise(again)
  toasts.show({ message: 'Loading it again…' })
  yield* Effect.promise(again)
  if (failed.size > 0) sayFailed()
})

/** The page's parts that could not load: asked again on a reconnect, or by the person. */
export const PageParts = { again, retry } as const
