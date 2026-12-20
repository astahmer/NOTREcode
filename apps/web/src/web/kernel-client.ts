import { connect, ProtocolError, type TransportClient } from '@notrecode/transport/client'
import { makeConditionalReads } from '@notrecode/transport/conditional-reads'
import { KernelClient } from '@notrecode/web-plugin/client'
import { followReads } from '@notrecode/web-plugin/followed-reads'
import { cacheAnswerStore } from './answer-store.ts'
import { followSettingReads } from './web-settings.ts'
import { type Effect as EffectType, Effect, Layer, type Option, Predicate, Stream } from 'effect'

export { KernelClient } from '@notrecode/web-plugin/client'

const contractDrift = (error: unknown): error is ProtocolError => error instanceof ProtocolError && error.kind === 'contract'

/** Imported when a drift happens: `build-skew.ts` reads the page's document, and the modules naming `KernelClient` also run in Node tests. */
const offerReload = Effect.promise(() => import('./build-skew.ts')).pipe(Effect.flatMap(module => module.BuildSkew.contractDrift))

/**
 * Marked before the call, since the takeover can drop the socket before the answer arrives (a `Disconnected` then means
 * nothing); unmarked only when the server says the restart failed, and the old server keeps serving.
 */
const restartAsked = (ok: boolean) => Effect.promise(() => import('./build-skew.ts')).pipe(Effect.flatMap(module => module.BuildSkew.restartAsked(ok)))

/**
 * A newer server took over and refuses a contract this page's build calls with (owner 2026-12-11: `notre-update` then
 * `notre serve` drew "threads.watch: this client's contract … differs" in every open panel). A read or a watch the server
 * refuses holds instead of failing, so each panel keeps what it drew, and the shell's bar offers the one reload that loads
 * the matching build; a refused mutation says so in the person's words. The page never reloads itself: the person picks
 * the moment (`build-skew.ts`), and drafts survive it.
 */
const holdingDriftedWatches = (client: TransportClient): TransportClient => ({
  ...client,
  invoke: (operation, input, options) =>
    (operation.id === 'serve.restart'
      ? Effect.andThen(
          restartAsked(true),
          client
            .invoke(operation, input, options)
            .pipe(Effect.tapError(error => (Predicate.isTagged(error, 'ServeRestartFailed') ? restartAsked(false) : Effect.void))),
        )
      : client.invoke(operation, input, options)
    ).pipe(
      Effect.catchIf(contractDrift, () =>
        Effect.andThen(
          offerReload,
          operation.kind === 'query'
            ? Effect.never
            : Effect.fail(
                new ProtocolError({
                  kind: 'contract',
                  message: `${operation.id} was not sent: the server was updated`,
                  // A reload that brings this back means the server serves a web build older than itself (`notre serve` says so).
                  hint: 'Reload the page to continue. If it says this again after a reload, rebuild the web UI on the server (`node apps/web/src/build.ts` in its checkout), then reload.',
                }),
              ),
        ),
      ),
    ),
  stream: (operation, input, options) =>
    client.stream(operation, input, options).pipe(Stream.catchIf(contractDrift, () => Stream.fromEffectDrain(offerReload).pipe(Stream.concat(Stream.never)))),
})

/**
 * The plugins' catalogs, which only a new kernel generation changes: each island reads them from one answer.
 * `plugins.catalog` is not one: its sources are other servers, read again on a Refresh within one generation.
 */
const pageCatalogs = ['ui.contributions', 'ui.operations', 'plugins.list', 'tools.list']

/**
 * Reads a reload or a second tab asks again and the server mostly answers the same: sent with the etag of the answer
 * kept on the device, so an unchanged one costs no body. Only answers that carry no credential: `config.get` stays out,
 * since an environment-layer value is a raw secret.
 */
const deviceKeptReads = [...pageCatalogs, 'agents.list']

/** The transport URL and token come from meta tags the dev entry injects; the browser socket is provided by the entry. */
export const kernelClientLayer = (options: {
  readonly url: string
  readonly token: string
  /** A new credential when a server that took this one's place refuses the old one (`ConnectOptions.renewToken`). */
  readonly renewToken?: EffectType.Effect<Option.Option<string>>
}) =>
  Layer.effect(
    KernelClient,
    connect(options.url, {
      token: options.token,
      ...(options.renewToken === undefined ? {} : { renewToken: options.renewToken }),
      client: { kind: 'web', name: 'NOTREcode web', platform: navigator.platform.slice(0, 40) },
      // A frozen server keeps the socket open: silence for 20 s brings the reconnect bar instead of a green dot (dogfood
      // 2026-12-04 #11).
      heartbeat: { interval: '10 seconds', timeout: '10 seconds' },
      // A page load read `ui.contributions` eight times from its islands (plans/work/web-sync-engine.md, S2).
      catalogs: pageCatalogs,
    }).pipe(
      Effect.provide(makeConditionalReads({ revalidate: deviceKeptReads, store: cacheAnswerStore(options.url) }).layer),
      Effect.flatMap(client => followReads(holdingDriftedWatches(client))),
      Effect.tap(followSettingReads),
      Effect.map(KernelClient.of),
    ),
  )
