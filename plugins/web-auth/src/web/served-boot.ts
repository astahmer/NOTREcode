import { chunkTries } from '@notrecode/transport/chunk-tries'
import type { TransportClient } from '@notrecode/transport/client'
import { KernelClient } from '@notrecode/web-plugin/client'
import type { ServedShellOptions } from '@notrecode/web-plugin/page-route'
import { ReloadQuiet } from '@notrecode/web-plugin/reload-quiet'
import { saveBeforeReload } from '@notrecode/web-plugin/reload-save'
import { toasts } from '@notrecode/web-plugin/toast'
import { viewer } from '@notrecode/web-plugin/viewer'
import { Effect, Option } from 'effect'
import type { mountLogin } from './login-page.ts'
import { type HeldCredential, LoginSession } from './session.ts'
import { PhoneLock } from './phone-lock.ts'
import { connectionWakes, watchHeldSession } from './session-watch.ts'

type LoginProps = Parameters<typeof mountLogin>[1]

const showLogin = async (container: HTMLElement, props: LoginProps) => {
  // oxlint-disable-next-line effect-antislop/no-domain-effect-run -- the served page's boot, before any runtime exists: the entry's own boundary
  const page = await Effect.runPromise(chunkTries(() => import('./login-page.ts')))
  page.mountLogin(container, props)
}

const showLock = async (container: HTMLElement, props: { readonly token: string; readonly error: string }) => {
  // oxlint-disable-next-line effect-antislop/no-domain-effect-run -- the served page's boot, before any runtime exists: the entry's own boundary
  const page = await Effect.runPromise(chunkTries(() => import('./phone-lock-page.ts')))
  page.mountPhoneLock(container, props)
}

/**
 * What a page whose session ended says when it cannot reload yet: a field the draft store does not keep holds words it would
 * drop, so a reload waits for that field and the person is told why, with the way out (Writing plugins 4). A toast rather
 * than the sign-in page, which would draw a second root over the app the person is still typing in.
 */
const sessionEnded = (): void => {
  toasts.show({ message: 'Your session ended. Reload the page to sign in again — the words in the field you are in are not kept.' })
}

/**
 * Follows the session on the shell's own connection: the watch checks over it from then on, so a served page opens one
 * WebSocket (the shell's) and never a throwaway one per check.
 */
const followSession = (credential: HeldCredential, client: TransportClient) =>
  Effect.runFork(
    watchHeldSession({
      check: LoginSession.watchedOn(client, credential),
      wakes: connectionWakes(client.status),
      onExpired: Effect.gen(function* () {
        // A phone that locked is still signed in: the reload shows its PIN screen, and forgetting the session would not.
        // It goes at once, with the draft kept: what a lock hides must not stay on screen while a field holds the focus.
        if (PhoneLock.locksHere() && (yield* PhoneLock.lockedNow(credential.current()))) {
          saveBeforeReload()
          return globalThis.location.reload()
        }
        // A session that ended reloads the page onto its sign-in screen; the person's typing must not be the page's last
        // words, so the reload waits for them to stop (`whenQuiet`): a server restart that expires the session used to take
        // the word under the cursor with it (owner 2026-12-22: "i got a page reload even tho i was typing"). A half-written
        // message holds it no longer than the longest wait, and a field nothing keeps is never dropped: the page says why.
        yield* ReloadQuiet.whenQuiet(
          Effect.sync(() => {
            // The running app owns its own root: reloading is the one plain way to give the page the sign-in screen, and the
            // fresh load finds no session, so it never mounts the app again. The address keeps the thread it was opened at.
            saveBeforeReload()
            LoginSession.clear()
            globalThis.location.reload()
          }),
          { ifHeld: Effect.sync(sessionEnded) },
        )
      }),
    }),
  )

/** The shell's welcome, where a served page starts following its session: it runs once the connection is live. */
const followOnConnect = (credential: HeldCredential) => Effect.flatMap(KernelClient, client => Effect.sync(() => void followSession(credential, client)))

/**
 * The served page: a link's code (a sign-in link, an invitation) is traded for a session and kept; a kept session is
 * proven and reused. A browser holding neither, at this machine, gets the server's own credential (PP7) and skips the
 * sign-in screen; everyone else signs in.
 */
export const enterServed = async (input: {
  readonly container: HTMLElement
  readonly fragmentCode: string
  readonly mountShell: (options: ServedShellOptions) => void
}) => {
  const enterLocal = async () => {
    // oxlint-disable-next-line effect-antislop/no-domain-effect-run -- the served page's boot, before any runtime exists: the entry's own boundary
    const local = await Effect.runPromise(LoginSession.local())
    if (Option.isNone(local)) return false
    viewer.participant = Option.some(local.value.participant.id)
    const credential = LoginSession.localCredential(local.value.token)
    input.mountShell({ token: credential.current(), renewToken: credential.renew, connected: followOnConnect(credential) })
    return true
  }
  let session = LoginSession.stored()
  if (input.fragmentCode !== '') {
    // oxlint-disable-next-line effect-antislop/no-domain-effect-run -- the served page's boot, before any runtime exists: the entry's own boundary
    const outcome = await Effect.runPromise(
      LoginSession.signIn(input.fragmentCode).pipe(
        Effect.match({
          onSuccess: session => ({ _tag: 'signed-in' as const, session }),
          onFailure: failure => ({ _tag: 'refused' as const, failure }),
        }),
      ),
    )
    if (outcome._tag === 'refused') {
      // A named guest link bound this browser: the sign-in screen reads the kept request and shows the wait.
      if (outcome.failure._tag === 'LoginWaiting') return showLogin(input.container, { mode: 'signin' })
      if (await enterLocal()) return
      return showLogin(input.container, { mode: 'signin', error: outcome.failure.message, hint: outcome.failure.hint })
    }
    session = Option.some(outcome.session.session)
  }
  // oxlint-disable-next-line effect-antislop/no-domain-effect-run -- the served page's boot, before any runtime exists: the entry's own boundary
  if (Option.isNone(session)) session = await Effect.runPromise(LoginSession.resume())
  // oxlint-disable-next-line effect-antislop/no-domain-effect-run -- the served page's boot, before any runtime exists: the entry's own boundary
  if (Option.isNone(session) && globalThis.location.hostname.endsWith('.ts.net')) session = await Effect.runPromise(LoginSession.tailnet())
  if (Option.isNone(session)) {
    // `<origin>/join`: the page where an outsider types the in-person code the sharer shows.
    if (globalThis.location.pathname === '/join') return showLogin(input.container, { mode: 'join' })
    if (await enterLocal()) return
    return showLogin(input.container, { mode: 'signin' })
  }
  const token = session.value.token
  const strict = LoginSession.takeStrict()
  if (PhoneLock.locksHere()) {
    // Before anything mounts: a locked phone draws its PIN screen and nothing of the app.
    // oxlint-disable-next-line effect-antislop/no-domain-effect-run -- the served page's boot, before any runtime exists: the entry's own boundary
    const lock = await Effect.runPromise(PhoneLock.atBoot({ token, strict }))
    if (lock._tag === 'locked') return showLock(input.container, { token, error: lock.error })
    Effect.runFork(PhoneLock.follow(token))
  }
  viewer.participant = Option.some(session.value.participant.id)
  // The normal load: the shell mounts on its own connection and the kept session is checked on it, so the composer never
  // waits for a throwaway socket (one round of handshake, Welcome and `ui.contributions` less: `verification/bench/tti`). A refusal
  // reloads this tab onto the strict path below, which probes before anything mounts and names the reason.
  if (!strict) {
    /** The next load asks first and names why it could not enter, then mounts nothing before it knows. */
    const strictBoot = Effect.sync(() => {
      LoginSession.strictNext()
      saveBeforeReload()
      globalThis.location.reload()
    })
    input.mountShell({
      token,
      // A first dial nothing answered reloads before the shell draws: no field is on screen yet, so it goes at once.
      refused: () => Effect.runFork(strictBoot),
      // Follow the session on this same connection, then check it once: a refusal reloads onto the strict path below.
      // That check lands beside the shell's mount, so its reload goes once the person stops typing (`whenQuiet`).
      connected: Effect.flatMap(KernelClient, client =>
        Effect.sync(() => void followSession({ current: () => token }, client)).pipe(Effect.andThen(LoginSession.check(client))),
      ).pipe(
        Effect.map(problem =>
          problem === 'served' || problem === 'unreachable'
            ? undefined
            : Effect.runFork(ReloadQuiet.whenQuiet(strictBoot, { ifHeld: Effect.sync(sessionEnded) })),
        ),
      ),
    })
    return
  }
  // oxlint-disable-next-line effect-antislop/no-domain-effect-run -- the served page's boot, before any runtime exists: the entry's own boundary
  const problem = await Effect.runPromise(LoginSession.probe(token))
  if (problem === 'expired') {
    LoginSession.clear()
    if (await enterLocal()) return
    return showLogin(input.container, {
      mode: 'expired',
      error: 'the server no longer accepts this session',
      hint: 'Run `notre web sign-in` for a fresh link.',
    })
  }
  // oxlint-disable-next-line effect-antislop/no-domain-effect-run -- the served page's boot, before any runtime exists: the entry's own boundary
  if (problem === 'exposure') return showLogin(input.container, await Effect.runPromise(LoginSession.unservedUi(session.value.token)))
  if (problem === 'unreachable')
    return showLogin(input.container, {
      mode: 'signin',
      error: 'could not reach this server',
      hint: 'Check that the `notre serve` process is still running, then reload the page.',
    })
  if (problem === 'broken')
    return showLogin(input.container, {
      mode: 'signin',
      error: 'this page and the server do not agree on what they can call',
      hint: 'Reload the page; if it persists, update NOTREcode so the served page and the server come from one build.',
    })
  input.mountShell({ token, connected: followOnConnect({ current: () => token }) })
}
