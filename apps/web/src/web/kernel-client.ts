import { pageCode } from '@notrecode/web-plugin/page-part'
import { chunkTries } from '@notrecode/transport/chunk-tries'
import { connect, Disconnected, ProtocolError, type TransportClient, Unauthenticated } from '@notrecode/transport/client'
import { makeReadLine } from '@notrecode/transport/read-line'
import { syncProbe } from '@notrecode/transport/sync-probe'
import { makeConditionalReads } from '@notrecode/transport/conditional-reads'
import { BrowserDevice } from '@notrecode/web-plugin/browser-device'
import { KernelClient } from '@notrecode/web-plugin/client'
import { followReads } from '@notrecode/web-plugin/followed-reads'
import { KeptChanges } from '@notrecode/web-plugin/shared-panel-kept'
import { cacheAnswerStore } from './answer-store.ts'
import { DrawnLayout } from './shell/drawn-layout.ts'
import { KeepaliveInvoke } from './keepalive-invoke.ts'
import { webClients } from './web-clients.gen.ts'
import { TabAnswers } from './tab-answers.ts'
import { followSettingReads } from './web-settings.ts'
import { Array, type Effect as EffectType, Effect, Layer, Option, Predicate, Stream } from 'effect'

export { KernelClient } from '@notrecode/web-plugin/client'

const contractDrift = (error: unknown): error is ProtocolError => error instanceof ProtocolError && error.kind === 'contract'

/** Imported when a drift happens: `build-skew.ts` reads the page's document, and the modules naming `KernelClient` also run in Node tests. */
const offerReload = (operation: string) => pageCode(() => import('./build-skew.ts')).pipe(Effect.flatMap(module => module.BuildSkew.contractDrift(operation)))

/**
 * Marked before the call, since the takeover can drop the socket before the answer arrives (a `Disconnected` then means
 * nothing); unmarked only when the server says the restart failed, and the old server keeps serving.
 */
const restartAsked = (ok: boolean) => pageCode(() => import('./build-skew.ts')).pipe(Effect.flatMap(module => module.BuildSkew.restartAsked(ok)))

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
          offerReload(operation.id),
          operation.kind === 'query'
            ? Effect.never
            : Effect.fail(
                new ProtocolError({
                  kind: 'contract',
                  message: `${operation.id} was not sent: the server was updated`,
                  // A reload that brings this back means the server serves a web build older than itself (`notre serve` says so).
                  hint: 'Reload the page. If this comes back, rebuild the web UI on the server (`node apps/web/src/build.ts` in its checkout) and reload.',
                }),
              ),
        ),
      ),
    ),
  stream: (operation, input, options) =>
    client
      .stream(operation, input, options)
      .pipe(Stream.catchIf(contractDrift, () => Stream.fromEffectDrain(offerReload(operation.id)).pipe(Stream.concat(Stream.never)))),
})

/**
 * A call by id for an id the held `ui.operations` answer lists under `queries` is a read: it shares in flight and leaves the
 * page's other answers fresh. The kind comes only from that server answer, never from a name pattern; an unknown id, no
 * held answer, or a caller's own `readOnly` goes through as it is. The client keeps the server's own answer, so nothing is
 * decoded here, and a new generation replaces the answer a call reads.
 */
export class ReadQueriesById {
  static readonly of = (client: TransportClient): TransportClient => ({
    ...client,
    invokeById: (operation, input, options) => {
      const held = options?.readOnly === undefined ? client.remembered?.('ui.operations', {}) : undefined
      const listed = typeof held === 'object' && held !== null && 'queries' in held ? held.queries : undefined
      return Array.isArray(listed) && listed.includes(operation)
        ? client.invokeById(operation, input, { ...options, readOnly: true })
        : client.invokeById(operation, input, options)
    },
  })
}

const connectionFailure = (error: unknown) =>
  error instanceof Unauthenticated || error instanceof Disconnected || (error instanceof ProtocolError && error.kind !== 'contract')

/**
 * A client that gave up (`closed`) fails every open watch and every later call with its one terminal reason (owner
 * 2026-12-20: the thread list, the pinned row, Automations, processes, the queue and the composer each drew "the session
 * ended"). The shell's connection card already says it once, with the reload; so a read or a watch holds what it drew,
 * and only a write the person sends fails with the reason. The same failure on a live connection is the call's own and
 * goes through: the status settles on `closed` only after a terminal end.
 */
export const holdingEndedReads = (client: TransportClient): TransportClient => {
  const ended = client.status.pipe(
    Stream.filter(status => status !== 'reconnecting'),
    Stream.runHead,
    Effect.map(status => Option.getOrUndefined(status) === 'closed'),
  )
  const holdOnEnd = <E>(error: E): Effect.Effect<never, E> => Effect.flatMap(ended, gone => (gone ? Effect.never : Effect.fail(error)))

  return {
    ...client,
    invoke: (operation, input, options) =>
      operation.kind === 'query'
        ? client.invoke(operation, input, options).pipe(Effect.catchIf(connectionFailure, holdOnEnd))
        : client.invoke(operation, input, options),
    invokeById: (operation, input, options) =>
      options?.readOnly === true
        ? client.invokeById(operation, input, options).pipe(Effect.catchIf(connectionFailure, holdOnEnd))
        : client.invokeById(operation, input, options),
    stream: (operation, input, options) =>
      client.stream(operation, input, options).pipe(Stream.catchIf(connectionFailure, error => Stream.fromEffect(holdOnEnd(error)))),
  }
}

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

/**
 * What an open thread asks again every 30 seconds and mostly hears unchanged, its cards and bands: the same answer costs no
 * body either. They say what the thread holds, so they stay in this page's memory.
 */
const pageKeptReads = ['ui.contextCards', 'ui.threadBands']

/** The transport URL and token come from meta tags the dev entry injects; the browser socket is provided by the entry. */
export const kernelClientLayer = (options: {
  readonly url: string
  readonly token: string
  /** A new credential when a server that took this one's place refuses the old one (`ConnectOptions.renewToken`). */
  readonly renewToken?: EffectType.Effect<Option.Option<string>>
}) =>
  Layer.effect(
    KernelClient,
    Effect.gen(function* () {
      const parts = Array.getSomes(yield* Effect.all(webClients))
      const reads = makeConditionalReads({
        revalidate: deviceKeptReads,
        inMemory: pageKeptReads,
        inTab: parts.flatMap(part => part.keptInTab ?? []),
        held: TabAnswers.take(options.url),
        store: cacheAnswerStore(options.url),
      })
      const answers = { ...reads, clear: Effect.andThen(Effect.sync(TabAnswers.clear), reads.clear) }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const keep = () => TabAnswers.keep({ server: options.url, answers: reads.tabAnswers() })
          globalThis.addEventListener?.('pagehide', keep)
          return keep
        }),
        keep => Effect.sync(() => globalThis.removeEventListener?.('pagehide', keep)),
      )
      const probe = yield* syncProbe
      const socketClient = yield* connect(options.url, {
        token: options.token,
        ...(options.renewToken === undefined ? {} : { renewToken: options.renewToken }),
        client: BrowserDevice.client(),
        // A frozen server keeps the socket open: silence for 20 s brings the reconnect bar instead of a green dot (dogfood
        // 2026-12-04 #11).
        heartbeat: { interval: '10 seconds', timeout: '10 seconds' },
        // A page load read `ui.contributions` eight times from its islands (apps/web/README.md "How the page syncs").
        catalogs: pageCatalogs,
        // Opening a long thread asked 109–144 things in its first second, and the page of messages waited behind them for up
        // to 6.7 s before the server began to read it (2026-12-24).
        joinReads: { line: makeReadLine, exceptReads: parts.flatMap(part => part.readsAtOnce ?? []) },
        // The sync inspector and `notre sync status` read it (apps/web/README.md "How the page syncs").
        probe,
        loadCode: chunkTries,
      }).pipe(
        Effect.tapErrorTag('Unauthenticated', () =>
          Effect.andThen(
            Effect.forEach(parts, part => part.forget, { discard: true }),
            answers.clear,
          ),
        ),
        Effect.provide(answers.layer),
      )
      const client: TransportClient = { ...socketClient, inspect: probe.inspect }
      // The last layout save a closing tab sends goes over HTTP to this same server (`keepalive-invoke.ts`).
      KeepaliveInvoke.configure({ url: options.url, token: options.token })

      const kept = yield* Effect.reduce(
        parts,
        () => client,
        (wrapped, part) => part.wrap(wrapped),
      )

      // Signing this device out drops the kept answers too, not only the thread pages, the arrangement it drew last and the
      // shared panels' unsent changes this tab kept (the question before it counted them).
      const forget = kept.forget === undefined ? answers.clear : Effect.andThen(kept.forget, answers.clear)
      return { ...kept, forget: Effect.andThen(Effect.andThen(Effect.sync(DrawnLayout.clear), KeptChanges.forget(kept.participant)), forget) }
    }).pipe(
      Effect.flatMap(client => followReads(holdingDriftedWatches(holdingEndedReads(client)))),
      Effect.map(ReadQueriesById.of),
      Effect.tap(followSettingReads),
      Effect.map(KernelClient.of),
    ),
  )
