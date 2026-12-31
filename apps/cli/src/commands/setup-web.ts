import { webSignIn } from '@notrecode/web-auth/contracts'
import { Effect, Option } from 'effect'
import { browserOpen } from '../browser-open.ts'
import { Output } from '../output.ts'
import { withCliRuntime } from '../runtime.ts'
import { served } from '../served.ts'
import { setupLink } from '../setup-link.ts'

/**
 * `notre setup --web`: the web UI's own setup page, `<server>/?setup`, the same full-page flow Settings › Setup and the
 * first-run card open. With this home's `notre serve` running, it prints that page's link (opening it from a terminal) with
 * a one-use login code, so a browser that never signed in lands on setup and not on the sign-in screen, then returns.
 * With none running it starts `notre serve` and announces the setup link instead of the plain login link.
 */
export const setupWeb = Effect.fn('setup web open')(function* (options: { readonly port: number | undefined }) {
  const live = yield* served.liveHere
  if (Option.isNone(live))
    return yield* Effect.flatMap(
      Effect.promise(() => import('./serve.ts')),
      serve => serve.runServe({ port: options.port, host: undefined, page: 'setup' }),
    )
  const origin = live.value
  return yield* withCliRuntime(({ kernel }) =>
    Effect.gen(function* () {
      const out = yield* Output
      // A server with sign-in off, or without the web-auth built-in, has no code to mint: the bare page is the way in.
      const link = yield* kernel.invoke(webSignIn, { origin }).pipe(
        Effect.map(minted => minted.link),
        Effect.orElseSucceed(() => origin),
      )
      const url = setupLink.url(link)
      const [first = '', ...rest] = setupLink.lines({ url, opened: yield* browserOpen.open({ url }), serving: false })
      yield* out.line(first)
      for (const line of rest) yield* out.status(line)
    }),
  )
})
