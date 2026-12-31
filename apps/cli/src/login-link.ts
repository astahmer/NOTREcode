import { webSignIn } from '@notrecode/web-auth/contracts'
import { Effect, Option } from 'effect'
import { ServerCalls, thinServerTarget } from './remote.ts'
import { served } from './served.ts'

/** What `web.signIn` answers: the one-use link, its terminal QR code, and what the person must fix before it works. */
export type LoginLink = typeof webSignIn.output.Type

/** `21:58` for a link's expiry: the local clock the person reads, not a timestamp. */
export const clockOf = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })

/** The line `notre web sign-in` prints and `notre serve` prints after a restart or a takeover: `web UI: <link>  (one use, expires 21:58)`. */
export const loginLinkLine = (link: LoginLink) => `web UI: ${link.link}  (one use, expires ${clockOf(link.expiresAt)})`

/**
 * A one-use login link for the `notre serve` this home runs, minted by that server over its own HTTP surface with the owner
 * credential this installation holds: what `notre serve` prints when it finds one already running, and what
 * `notre serve --restart` prints once the next server serves. Neither boots a kernel of its own — a second runtime on one
 * home would run its triggers and schedules twice, and the running server already has the store the code belongs in.
 *
 * `None` in an agent turn's shell: the link signs its reader in as the owner, which is the person's to ask for. `None` too
 * when that server answers no link (sign-in off, the web-auth built-in disabled), is too busy to answer now, or this shell cannot reach it.
 */
export const loginLinkFor = Effect.fn('serve login link')(function* (home: string) {
  const live = yield* served.servingServer(home)
  if (Option.isNone(live)) return Option.none<LoginLink>()
  const target = yield* thinServerTarget({ url: live.value.url }).pipe(Effect.option, Effect.map(Option.flatten))
  if (Option.isNone(target) || target.value.caller !== undefined) return Option.none<LoginLink>()
  return yield* ServerCalls.rendered(target.value, webSignIn, {}).pipe(
    Effect.map(link => Option.some(link)),
    Effect.catchCause(cause => Effect.logDebug('serve: the running server minted no sign-in link', cause).pipe(Effect.as(Option.none<LoginLink>()))),
  )
})
