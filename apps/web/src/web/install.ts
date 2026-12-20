import { Effect, Schema, Stream } from 'effect'

/**
 * The installable app (PWA): the service worker that lets the shell start offline (`public/sw.js`), and the browser's
 * install prompt, which the shell offers as a button once the browser says the app can be installed.
 */
interface InstallPrompt extends Event {
  readonly prompt: () => Promise<void>
  readonly userChoice: Promise<{ readonly outcome: string }>
}

const isInstallPrompt = (event: Event): event is InstallPrompt => 'prompt' in event && typeof event.prompt === 'function'

let deferred: InstallPrompt | undefined

const InstallEvent = Schema.Literals(['available', 'installed'])

/** `available` when the browser offers installation (the event is kept for `promptInstall`), `installed` once done. */
export const installEvents: Stream.Stream<typeof InstallEvent.Type> =
  typeof window === 'undefined'
    ? Stream.empty
    : Stream.merge(
        Stream.fromEventListener<Event>(window, 'beforeinstallprompt').pipe(
          Stream.filter(isInstallPrompt),
          Stream.map(event => {
            // The browser's own mini-infobar would show beside the shell's button: one way to install, the shell's.
            event.preventDefault()
            deferred = event
            return 'available' as const
          }),
        ),
        Stream.fromEventListener<Event>(window, 'appinstalled').pipe(
          Stream.map(() => {
            deferred = undefined
            return 'installed' as const
          }),
        ),
      )

/** The browser refusing to show its dialog: no user gesture, or the prompt it already used. */
class InstallPromptFailed extends Schema.TaggedError<InstallPromptFailed>()('InstallPromptFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

// The prompt a browser refuses to show is not one this page can force: the answer is `unavailable`, and the browser's
// own install affordance stays the way in.
const promptHint = 'install it from the browser menu (⋯ › Install, or the address bar icon)'

/** Shows the browser's install dialog; the answer is `accepted`, `dismissed`, or `unavailable` after a reload. */
export const promptInstall: Effect.Effect<string> = Effect.gen(function* () {
  // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: `deferred` is cleared before the prompt resolves
  const event = deferred
  if (event === undefined) return 'unavailable'
  deferred = undefined
  return yield* Effect.tryPromise({
    try: async (): Promise<string> => {
      await event.prompt()
      return (await event.userChoice).outcome
    },
    catch: cause => new InstallPromptFailed({ message: `the install dialog did not open (${String(cause)})`, hint: promptHint }),
  }).pipe(Effect.catchTag('InstallPromptFailed', () => Effect.succeed('unavailable')))
})

/** Registers the service worker; a page served over plain HTTP from a LAN address is not a secure context and has none. */
export const registerServiceWorker = () => {
  if (!('navigator' in globalThis) || !('serviceWorker' in navigator) || !globalThis.isSecureContext) return
  // The build names the worker's cache (`public/sw.js`): a new build is a new worker that drops the old build's chunks.
  const build = document.querySelector('meta[name="notrecode-build"]')?.getAttribute('content') ?? undefined
  const register = () =>
    navigator.serviceWorker
      .register(build === undefined ? '/sw.js' : `/sw.js?build=${encodeURIComponent(build)}`, { scope: '/' })
      .catch((error: unknown) => console.warn('notrecode: the offline shell is unavailable', error))
  // A worker that installs during boot claims the page and routes every boot chunk through its cache: it registers
  // once the page has loaded and the main thread is idle, so it never competes with the first paint.
  const whenIdle = () => ('requestIdleCallback' in globalThis ? requestIdleCallback(register, { timeout: 5000 }) : setTimeout(register, 1000))
  if (document.readyState === 'complete') whenIdle()
  else globalThis.addEventListener('load', whenIdle, { once: true })
}
