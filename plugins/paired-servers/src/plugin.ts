import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { callerIsPerson, callerRootedAtOwner } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import type { WebServer } from '@notrecode/runtime-contracts/servers'
import { type Duration, Effect, Layer, Option, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import type { Socket } from 'effect/socket'
import {
  serversAdd,
  serversCheck,
  serverInvokeWrites,
  serversRemove,
  serversSuggest,
  WebServerFailure,
  webOpen,
  webServerInvoke,
  webServers,
  webServerStart,
  webServerTurns,
} from './contracts.ts'
import { addServer, checkServer, removeServer } from './pairing.ts'
import { makeServerLinks } from './server-links.ts'
import { makeServerRowsStore } from './server-rows-store.ts'
import { serverThreadContributions } from './server-threads.ts'
import { PairedServersOptions, type PairedServersOptions as PairedServersSettings } from './settings.ts'

/** `plugins.builtin.paired-servers.config` plus the seams the host and a test inject. */
export interface PairedServersPluginOptions extends PairedServersSettings {
  /**
   * Resolves a stored `secret:ALIAS` server-side, the way every other credential is read: `web.open` sends the value
   * across the network to the server that issued it and never prints the reference or the value. The runtime passes its
   * `Secrets` service; without one, `web.open` refuses instead of sending a literal reference.
   */
  readonly resolveSecret?: ((ref: string) => Effect.Effect<string, { readonly message: string }>) | undefined
  /** HTTP for the one call `web.open` makes to a paired server. Default: the platform `fetch`. */
  readonly http?: Layer.Layer<HttpClient.HttpClient> | undefined
  /**
   * The sockets to paired servers whose threads this server lists and opens. Default: the platform `WebSocket`, 1.5 s per
   * dial and per list read, 15 s per read of an open thread, an offline server left alone 10 s.
   */
  readonly links?:
    | {
        readonly webSocket?: Layer.Layer<Socket.WebSocketConstructor> | undefined
        readonly openTimeout?: Duration.Input | undefined
        readonly retryAfter?: Duration.Input | undefined
        readonly listBudget?: Duration.Input | undefined
        readonly readTimeout?: Duration.Input | undefined
        readonly redial?: Duration.Input | undefined
      }
    | undefined
}

const failure = (message: string, hint: string) => new WebServerFailure({ message, hint })

/** What a paired server answers `POST /invoke/web.signIn` with: the link, its terminal QR and when it expires. */
const LoginAnswer = Schema.Struct({ link: Schema.String, expiresAt: Schema.Int })

/** What a paired server's transport answers a refused call with: its message (or error) and the next step. */
const ServerRefusal = Schema.Struct({
  error: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
})

const decodeMentionProject = Schema.decodeUnknownOption(Schema.Struct({ project: Schema.NonEmptyString }))
const CreatedThread = Schema.Struct({ id: Schema.String })
const StartedThread = Schema.Struct({ thread: CreatedThread })

/** What `threads.create` or `workspaces.startThread` is asked on the paired server. */
type ServerThreadRequest = { title: string; project?: string; base?: string }

const isLoopback = (url: URL) => url.hostname === 'localhost' || url.hostname === '[::1]' || url.hostname.startsWith('127.')

/** `<origin>/#login=<code>` opens the thread there once signed in: `?thread=` goes before the fragment (`login-page.ts`). */
const linkToThread = (link: string, thread: string) => {
  const at = link.indexOf('#')
  const head = at === -1 ? link : link.slice(0, at)
  const fragment = at === -1 ? '' : link.slice(at)
  return `${head}${head.includes('?') ? '&' : '?'}thread=${encodeURIComponent(thread)}${fragment}`
}

/** The thread's plain address: it opens for a person whose browser is already signed in there. */
const addressOfThread = (server: WebServer, thread: string) => linkToThread(`${server.url.replace(/\/+$/u, '')}/`, thread)

/** A paired server knows this installation's owner, so what is opened or started there is the owner's to ask for. */
const ownerRooted = Effect.map(callerRootedAtOwner, owner =>
  owner ? Verdict.allow : Verdict.deny("a paired server is the owner's to open. Ask the owner to invite you on that server."),
)
const ownerOnly = { name: 'owner-only', guard: () => ownerRooted }

const changesServer = (operation: typeof webServerInvoke.input.Type.operation) => serverInvokeWrites.some(write => write === operation)

const exposures = exposeTools({
  name: 'paired-servers',
  entries: [
    {
      _tag: 'Tool',
      operation: webServers.id,
      cli: { capabilities: [] },
      render: {
        _tag: 'Table',
        rows: 'servers',
        columns: [
          { label: 'name', value: '{name}' },
          { label: 'url', value: '{url}' },
        ],
        empty: 'no server is configured on this installation.',
        after: ['{@count|no:next: `notre serve` mints the link; `notre servers add` pairs it}'],
      },
    },
    { _tag: 'Tool', operation: webOpen.id, cli: { positional: ['server'], capabilities: [] }, render: { _tag: 'Text', lines: ['open {link}'] } },
    {
      _tag: 'Tool',
      operation: webServerStart.id,
      cli: { path: ['web', 'start'], positional: ['server', 'title'], flags: { text: 'text', project: 'project' }, capabilities: [] },
      render: { _tag: 'Text', lines: ['{thread}: open {link}'] },
    },
    {
      _tag: 'Tool',
      operation: serversCheck.id,
      cli: { positional: ['url'], capabilities: [] },
      render: { _tag: 'Text', lines: ['{url} answers as a NOTREcode server; pair it as {name}'] },
    },
    {
      _tag: 'Tool',
      operation: serversSuggest.id,
      cli: { capabilities: [] },
      render: {
        _tag: 'Table',
        rows: 'machines',
        columns: [
          { label: 'name', value: '{name}' },
          { label: 'url', value: '{url}' },
          { label: 'os', value: '{os}' },
          { label: 'online', value: '{online|map:true=yes,false=no}' },
          { label: 'from', value: '{source}' },
        ],
        empty: 'no machine to suggest: enable a plugin that knows some, such as `notre plugins enable tailscale`.',
      },
    },
    // The hand-written `notre servers add` (package.json `replaces`) takes the generated command's place: it confirms and prints.
    { _tag: 'Tool', operation: serversAdd.id, render: { _tag: 'Text', lines: ['paired {name} · {url}'] } },
    // Replaced the same way by the hand-written `notre servers remove`, which asks first.
    {
      _tag: 'Tool',
      operation: serversRemove.id,
      destructive: true,
      render: { _tag: 'Text', lines: ['{removed|map:true=removed,false=would remove} {name} · {url}'] },
    },
    {
      _tag: 'Internal',
      operation: webServerInvoke.id,
      reason: "the new-thread page's start bar reads a paired server's folders and start options through it; a tool caller asks that server directly",
    },
    {
      _tag: 'Internal',
      operation: webServerTurns.id,
      reason: "the thread list's feed of fleet rows; a tool caller follows one fleet thread with agent.events and its server:<name>/<id> thread id",
    },
  ],
})

/**
 * The servers this installation signs into (VISION §5.14): listed by name, opened with a link the paired server mints,
 * and started threads on, with the token kept here. Serving the page is `web-app`'s; signing a browser in to this server
 * is `web-auth`'s.
 */
export const pairedServersPlugin = (options: PairedServersPluginOptions = {}) =>
  definePlugin({
    id: 'paired-servers',
    version: '0.1.0',
    operations: [webServers, webOpen, webServerInvoke, webServerTurns, webServerStart, serversCheck, serversAdd, serversRemove, serversSuggest],
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(PairedServersOptions)(options)
      const servers = settings.servers ?? []

      /**
       * The servers this installation signs into, by name and address: the same `paired-servers.servers` entries `notre servers`
       * writes and `--server` reads. Never their tokens: a token is a credential, and this answer crosses the transport.
       */
      const listServers = () =>
        Effect.forEach(servers, server => Effect.map(links.status(server), link => ({ name: server.name, url: server.url, ...link }))).pipe(
          Effect.map(listed => ({ servers: listed })),
        )

      /** The paired server's token: resolved here, on the machine that keeps it, and never named in a message. */
      const tokenOf = (server: WebServer): Effect.Effect<string, WebServerFailure> =>
        Effect.gen(function* () {
          const resolve = options.resolveSecret
          if (resolve === undefined)
            return yield* failure(
              `the token ${server.name} was paired with cannot be read in this process`,
              'Run `notre web open` where this installation keeps its secret store, then retry.',
            )
          return yield* resolve(server.token).pipe(
            Effect.mapError(cause =>
              failure(
                `the token ${server.name} was paired with cannot be read: ${cause.message}`,
                `Pair it again with a fresh link: run \`notre web sign-in\` on ${server.name}, then \`notre servers add ${server.name} <url> --code <code>\` here.`,
              ),
            ),
          )
        })

      /** One named server's answer when the transport cannot reach it: the paired address, never a bare protocol error. */
      const unreachableServer = (server: WebServer) => (error: { readonly message: string }) =>
        failure(
          `could not reach ${server.name} at ${server.url}: ${error.message}`,
          'Start `notre serve` on that machine (or check `notre servers list`), then retry.',
        )

      /** One paired server by name, or the refusal naming the ones this installation does know. */
      const pairedServer = (name: string) => {
        const server = servers.find(entry => entry.name === name)
        if (server !== undefined) return Effect.succeed(server)
        const names = servers.map(entry => entry.name)
        return Effect.fail(
          failure(
            `no server is named ${name}`,
            names.length === 0
              ? 'Pair one first: run `notre web sign-in` on that server, then `notre servers add <name> <url> --code <code>` here.'
              : `Pair it with \`notre servers add ${name} <url> --code <code>\`, or use one of: ${names.join(', ')}.`,
          ),
        )
      }

      /**
       * One operation on a paired server, over the transport's HTTP surface (`POST /invoke/<operation>`). The stored token
       * is that call's caller and never reaches the browser; a refused token names the pair again instead of guessing what
       * changed, and the server's own refusal keeps its words.
       */
      const callServer = (server: WebServer, operation: string, body: Schema.Json) =>
        Effect.gen(function* () {
          const token = yield* tokenOf(server)
          const client = yield* HttpClient.HttpClient
          const request = HttpClientRequest.post(`${server.url.replace(/\/+$/u, '')}/invoke/${operation}`).pipe(
            HttpClientRequest.setHeader('authorization', `Bearer ${token}`),
            HttpClientRequest.bodyJsonUnsafe(body),
          )
          const response = yield* client.execute(request).pipe(Effect.mapError(unreachableServer(server)))
          if (response.status === 401 || response.status === 403)
            return yield* failure(
              `${server.name} refused the token this installation keeps for it`,
              `Pair it again with a fresh link: run \`notre web sign-in\` on ${server.name}, then \`notre servers add ${server.name} <url> --code <code>\` here.`,
            )
          if (response.status !== 200) {
            const refusal = yield* HttpClientResponse.schemaBodyJson(ServerRefusal)(response).pipe(Effect.option)
            return yield* Option.match(refusal, {
              onNone: () =>
                failure(
                  `${server.name} answered HTTP ${String(response.status)} for ${operation}`,
                  'The server and this command must run the same version; restart `notre serve` there and retry.',
                ),
              onSome: answer =>
                failure(
                  `${server.name} refused ${operation}: ${answer.message ?? answer.error ?? 'no reason given'}`,
                  answer.hint ?? `Check ${operation} on ${server.name} with \`notre doctor\` there.`,
                ),
            })
          }
          return yield* HttpClientResponse.schemaBodyJson(Schema.Json)(response).pipe(
            Effect.mapError(() =>
              failure(
                `${server.name} answered ${operation} with something this server cannot read`,
                'The server and this command must run the same version; restart `notre serve` there and retry.',
              ),
            ),
          )
        }).pipe(Effect.provide(options.http ?? FetchHttpClient.layer))

      /** An answer from a paired server, decoded once at this boundary. */
      const decodeAnswer =
        <A>(schema: Schema.Codec<A, unknown>, server: WebServer, operation: string) =>
        (answer: Schema.Json) =>
          Schema.decodeUnknownEffect(schema)(answer).pipe(
            Effect.mapError(() =>
              failure(
                `${server.name} answered ${operation} with something this server cannot read`,
                'The server and this command must run the same version; restart `notre serve` there and retry.',
              ),
            ),
          )

      /**
       * The link that signs a browser in there. A server reached through a port on this machine (the fleet's connection)
       * knows only its own local address, where no browser here finds it: it is asked again for the address used here.
       */
      const loginOn = (server: WebServer) =>
        Effect.gen(function* () {
          const mint = (input: { readonly origin?: string }) =>
            callServer(server, 'web.signIn', input).pipe(Effect.flatMap(decodeAnswer(LoginAnswer, server, 'web.signIn')))
          const answer = yield* mint({})
          const own = new URL(answer.link)
          const here = new URL(server.url)

          return own.origin !== here.origin && isLoopback(own) && isLoopback(here) ? yield* mint({ origin: here.origin }) : answer
        })

      /** `web.open`: the login link a paired server mints for its own browser session. */
      const openOnServer = (input: { readonly server: string }) =>
        Effect.gen(function* () {
          const server = yield* pairedServer(input.server)
          const answer = yield* loginOn(server)

          return { link: answer.link, expiresAt: answer.expiresAt }
        }).pipe(Effect.withSpan('web server open'))

      /**
       * Calls that change something on a paired server, under the caller's own name: a person's go with the token, anyone
       * else's over a connection that names them. Fails before anything is sent when that server does not take the name.
       */
      const actingOn = Effect.fn('paired server act')(function* (server: WebServer) {
        const named = (yield* callerIsPerson) ? undefined : yield* links.acting(server)
        const say = (operation: string, body: Schema.Json) =>
          named === undefined
            ? callServer(server, operation, body)
            : named
                .invokeById(operation, body)
                .pipe(
                  Effect.mapError(error =>
                    failure(`${server.name} refused ${operation}: ${error.message}`, `Ask a person to do it on ${server.name} themselves.`),
                  ),
                )

        return { person: named === undefined, say }
      })

      /** `web.serverInvoke`: one allowlisted read or pick on a paired server, for the new-thread page's start bar. */
      const invokeOnServer = (input: typeof webServerInvoke.input.Type) =>
        Effect.gen(function* () {
          const server = yield* pairedServer(input.server)
          if (input.operation === 'fs.mentions') {
            const request = decodeMentionProject(input.input)
            if (Option.isNone(request)) return { paths: [], total: 0, truncated: false }
            return yield* callServer(server, input.operation, { project: request.value.project, limit: 20000 })
          }
          if (!changesServer(input.operation)) return yield* callServer(server, input.operation, input.input)
          const { say } = yield* actingOn(server)

          return yield* say(input.operation, input.input).pipe(Effect.flatMap(decodeAnswer(Schema.Json, server, input.operation)))
        }).pipe(Effect.scoped, Effect.withSpan('web server invoke', { attributes: { operation: input.operation } }))

      /**
       * `web.serverStart`: a thread started on a paired server, as the new-thread page starts one here — created (with its
       * own workspace when asked), its first message posted, its default agent run — and the link that opens it there,
       * signed in for the person who asked and plain for anyone acting for them.
       */
      const startOnServer = (input: typeof webServerStart.input.Type) =>
        Effect.gen(function* () {
          const server = yield* pairedServer(input.server)
          // Before the thread is made: a server that cannot take an agent's own message gets no empty thread either.
          const { person, say } = yield* actingOn(server)
          const request: ServerThreadRequest = { title: input.title }
          if (input.project !== undefined) request.project = input.project
          if (input.workspace?.base !== undefined) request.base = input.workspace.base
          const thread =
            input.workspace === undefined
              ? (yield* say('threads.create', request).pipe(Effect.flatMap(decodeAnswer(CreatedThread, server, 'threads.create')))).id
              : (yield* say('workspaces.startThread', request).pipe(Effect.flatMap(decodeAnswer(StartedThread, server, 'workspaces.startThread')))).thread.id
          if (input.text.trim() !== '') yield* say('messages.send', { thread, parts: [{ _tag: 'Text', text: input.text }] })
          yield* say('agent.run', { threadId: thread })
          if (!person) return { thread, link: addressOfThread(server, thread) }
          const login = yield* loginOn(server)

          return { thread, link: linkToThread(login.link, thread) }
        }).pipe(Effect.scoped, Effect.withSpan('web server start'))

      const store = yield* makeServerRowsStore
      const initial = settings.serverThreads === false ? new Map() : yield* store.load
      const links = yield* makeServerLinks({
        servers,
        lastAnswered: new Map([...initial].map(([server, known]) => [server, known.answeredAt])),
        tokenOf,
        webSocket: options.links?.webSocket,
        openTimeout: options.links?.openTimeout,
        retryAfter: options.links?.retryAfter,
      })

      // The routes forward a paired server's thread reads and writes, so with no server paired none would ever forward. Their
      // module names the members and presence contracts, which a solo home never loads (M55): it is imported only once a
      // server is paired, and adding one writes the config that builds the next generation with it.
      const routes =
        settings.serverThreads === false || servers.length === 0
          ? [contribute(webServerTurns).impl({ name: 'none', run: () => Stream.empty })]
          : (yield* Effect.promise(() => import('./server-thread-routes.ts'))).serverThreadRoutes({
              servers,
              links,
              readTimeout: options.links?.readTimeout,
              redial: options.links?.redial,
            })

      return [
        // Each binds only when the plugin that defines the operation is loaded: a home without runs or the agent loop still opens threads.
        ...(settings.serverThreads === false
          ? routes
          : [...serverThreadContributions({ servers, links, listBudget: options.links?.listBudget, redial: options.links?.redial, store, initial }), ...routes]
        ).map(whenLoaded),
        whenLoaded(contribute(secretsSet).finalize({ name: 'server-token', map: output => Effect.as(links.tokenStored(output.alias), output) })),
        contribute(webServers).impl({ name: 'config', strength: 'default', run: listServers }),
        contribute(webOpen).admit(ownerOnly),
        contribute(webServerStart).admit(ownerOnly),
        contribute(webServerInvoke).admit({
          name: 'owner-only-writes',
          guard: input => (input.operation === 'fs.mentions' || changesServer(input.operation) ? ownerRooted : Effect.succeed(Verdict.allow)),
        }),
        contribute(webOpen).impl({ name: 'web', strength: 'default', run: openOnServer }),
        contribute(webServerInvoke).impl({ name: 'web', strength: 'default', run: invokeOnServer }),
        contribute(webServerStart).impl({ name: 'web', strength: 'default', run: startOnServer }),
        contribute(serversCheck).impl({
          name: 'web',
          strength: 'default',
          run: input => checkServer(input).pipe(Effect.provide(options.http ?? FetchHttpClient.layer)),
        }),
        contribute(serversAdd).impl({
          name: 'web',
          strength: 'default',
          run: input =>
            addServer(input, reference =>
              options.resolveSecret === undefined
                ? Effect.fail(
                    failure(
                      `${reference} cannot be read in this process`,
                      'Run the command where this installation keeps its secret store, or pass the token itself.',
                    ),
                  )
                : options
                    .resolveSecret(reference)
                    .pipe(
                      Effect.mapError(() =>
                        failure(
                          `${reference} could not be read`,
                          `Store it with \`notre secrets set ${reference.replace(/^secret:/u, '')}\`, then connect again.`,
                        ),
                      ),
                    ),
            ).pipe(Effect.provide(options.http ?? FetchHttpClient.layer)),
        }),
        contribute(serversRemove).impl({ name: 'web', strength: 'default', run: removeServer }),
        // The seam a plugin that knows machines wraps: on its own, nothing to suggest.
        contribute(serversSuggest).impl({ name: 'none', strength: 'default', run: () => Effect.succeed({ machines: [], notes: [] }) }),
        whenLoaded(exposures),
      ]
    }),
  })
