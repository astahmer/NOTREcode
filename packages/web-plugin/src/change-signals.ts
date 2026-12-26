import { encodedOperation } from '@notrecode/transport/client'
import { heardTogether } from '@notrecode/runtime-contracts/heard'
import { settled } from '@notrecode/runtime-contracts/settled'
import { Effect, Option, Schema, Stream } from 'effect'
import { Connection, KernelClient } from './client.ts'
import type { FollowedWatch } from './followed-watch.ts'
import { pageSignalTiming } from './page-signal-timing.ts'

/** A view reads again once a burst of writes (a reorder, a refresh that records every account) is quiet, and at the latest 2 s after its first. */
const settle = { quiet: '150 millis', atMost: '2 seconds' } as const

interface Followed {
  readonly watch?: ReadonlyArray<string | FollowedWatch> | undefined
  readonly settings?: ((key: string) => boolean) | undefined
  /**
   * The server's plugins being replaced (a settings write, a reload) is a change too: a watch then starts over and tells
   * only what holds from there, so what ended during the swap (a question answered elsewhere) is told by nobody.
   */
  readonly reloads?: boolean | undefined
}

const SettingKey = Schema.Struct({ key: Schema.String })
const keyOf = Schema.decodeUnknownOption(SettingKey)

const hold = Effect.suspend(() => pageSignalTiming.now?.untilShown ?? Effect.void)

const followed = (input: Followed): Stream.Stream<void, never, KernelClient> =>
  Stream.unwrap(
    KernelClient.use(client => {
      const follow = (watch: string | FollowedWatch) =>
        (typeof watch === 'string' ? client.stream(encodedOperation(watch, 'subscription'), {}) : watch(client)).pipe(Stream.catch(() => Stream.empty))
      const accepts = input.settings
      // The page follows every written setting from its start, so this joins that stream and sends nothing. It must not wait
      // in the page's line (`WaitingLine`) as a request does: a setting written between the view's read and its turn is lost.
      const written = Connection.of(client)
        .stream(encodedOperation('config.changes', 'subscription'), {}, { follow: { late: true } })
        .pipe(Stream.catch(() => Stream.empty))
      const settings = accepts === undefined ? [] : [written.pipe(Stream.filter(change => Option.exists(keyOf(change), decoded => accepts(decoded.key))))]
      const returns = Stream.tap(Connection.returns(client), () => pageSignalTiming.now?.afterMessages(client) ?? Effect.void)
      const reloads = input.reloads === true ? [Stream.drop(client.generations, 1)] : []
      const sources = [...(input.watch ?? []).map(follow), ...settings, ...reloads, returns]
      return Effect.succeed(heardTogether(sources.map(Stream.as(undefined))))
    }),
  )

/**
 * Every change a view follows, unsettled, for a view whose read is too heavy for `changeSignals`' limit and that paces
 * them itself: each event of the named `watch` subscriptions (`accounts.watch`, `threads.watch`…) and
 * each written setting whose key `settings` accepts (`config.changes`). A subscription the page cannot reach (its plugin
 * off, the operation not exposed) is left out: the others still signal, and with none the stream only signals a reconnect.
 *
 * A connection that is back after a drop is a change too: most of these subscriptions only say "something changed" and
 * replay nothing, so what changed during the cut would stay unseen. A view off screen hears nothing until it is shown,
 * then what it missed (at most two changes at once). A reconnect's change comes once the open threads have their messages
 * again, or 2 s later: a server that has just started answers slowly, and the text comes first. The `signal-watches` tree
 * rule keeps views on this feed.
 */
export const changeEvents = (input: Followed): Stream.Stream<void, never, KernelClient> => followed(input).pipe(settled({ quiet: 0, atMost: 0, hold }))

/**
 * When a view must read again: every change it follows (`changeEvents`), settled into one signal per burst, and one
 * for all it missed off screen. A view that draws stored state follows this instead of a timer, so a change saved anywhere
 * (another panel, the CLI, an agent) shows everywhere at once.
 */
export const changeSignals = (input: Followed): Stream.Stream<void, never, KernelClient> => followed(input).pipe(settled({ ...settle, hold }))
