import { Participants } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { secretsRemove, secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { ServerList, serversConfigKey, WebServer, WebUrl } from '@notrecode/runtime-contracts/servers'
import { Effect, Option, Redacted, Schema } from 'effect'
import { HttpClient, HttpClientRequest } from 'effect/http'
import { WebServerFailure, type serversAdd, type serversCheck, type serversRemove } from './contracts.ts'

/**
 * Pairing a remote `notre serve` (`servers.check`, `servers.add`, `servers.remove`): the one-time code minted on the server (`notre web sign-in`,
 * or the link `notre serve` prints) becomes a token stored through the secret store and recorded in `paired-servers.servers`,
 * the entries `web.servers` lists and `--server` reads. `notre servers add` and the web UI's Add a machine both call these.
 */

const failure = (message: string, hint: string) => new WebServerFailure({ message, hint })

/** `config.get`'s answer, decoded here: naming the operation keeps the config plugin's package out of this one. */
const ConfigSettings = Schema.Struct({ settings: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Json })) })

/** The server answers the one-time code with the browser session token that replaces it. */
const Redeemed = Schema.Struct({ token: Schema.String, participant: Schema.Unknown, expiresAt: Schema.Int })

/** The refusal the served page gets: a message and the one next step, never echoed back into a credential. */
const Refusal = Schema.Struct({ error: Schema.String, hint: Schema.optionalKey(Schema.String) })

const Health = Schema.Struct({ status: Schema.Literal('ok') })

const malformed = (reason: string) =>
  failure(
    `the configured servers are not a list of {name, url, token}: ${reason}`,
    `Fix ${serversConfigKey} with \`notre config set ${serversConfigKey} '[]'\`, then pair the server again with \`notre servers add <name> <url> --code <code>\`.`,
  )

/** A login link carries its code after `#login=`; a bare address is accepted too, so both `notre web sign-in` shapes work. */
const codeOf = (value: string) => {
  const marker = '#login='
  const at = value.indexOf(marker)
  if (at === -1) return { url: value.trim(), code: undefined }
  const code = value.slice(at + marker.length).trim()
  return { url: value.slice(0, at).trim(), code: code.length === 0 ? undefined : code }
}

/** The `secret:ALIAS` a server's token is stored under: one namespace pairing owns, derived from the name. */
const aliasOf = (name: string): string => `SERVER_${name.toUpperCase().replace(/[^A-Z0-9_]/gu, '_')}`

/** A pairing name from the address: the host's first label (`box` for `box.tail1234.ts.net`), `local` on loopback. */
const nameFrom = (url: URL) => {
  const host = url.hostname.replace(/^\[|\]$/gu, '')
  if (host === 'localhost' || host === '::1' || host.startsWith('127.')) return 'local'
  if (/^[\d.]+$/u.test(host) || host.includes(':')) return host
  return host.split('.')[0] ?? host
}

const unreachable = (url: string, error: { readonly message: string }) =>
  failure(
    `could not reach ${url}: ${error.message}`,
    'Check the address and that `notre serve` listens there; on another machine, `notre doctor --remote-url <url>` says what answers.',
  )

const originOf = (typed: string) =>
  Schema.decodeUnknownEffect(WebUrl)(typed).pipe(
    Effect.map(url => new URL(url)),
    Effect.mapError(error =>
      failure(
        `${typed === '' ? 'an empty address' : typed} is not an http(s) URL: ${error.message}`,
        'Pass the address `notre serve` printed, like http://127.0.0.1:7340 or https://box.tail1234.ts.net:7340.',
      ),
    ),
  )

/** `servers.check`: the server's `/health`, read without a code; the pairing it would record. */
// oxlint-disable-next-line antislop/no-export-bag -- the three pairing operations' implementations: the plugin binds each to its operation, and a class would only wrap them.
export const checkServer = (input: typeof serversCheck.input.Type) =>
  Effect.gen(function* () {
    const link = codeOf(input.url)
    const url = yield* originOf(link.url)
    const client = yield* HttpClient.HttpClient
    const response = yield* client.execute(HttpClientRequest.get(`${url.origin}/health`).pipe(HttpClientRequest.setHeader('accept', 'application/json'))).pipe(
      Effect.timeout('10 seconds'),
      Effect.mapError(error => unreachable(url.origin, { message: error._tag === 'TimeoutError' ? 'no answer within 10 seconds' : error.message })),
    )
    const body = yield* response.text.pipe(Effect.mapError(error => unreachable(url.origin, error)))
    const healthy = response.status === 200 && Option.isSome(Schema.decodeUnknownOption(Schema.fromJsonString(Health))(body))
    if (!healthy)
      return yield* failure(
        `${url.origin} answered, but not as a NOTREcode server (HTTP ${String(response.status)})`,
        'Check the port: `notre serve` prints the address it listens on, and `notre doctor --remote-url <url>` says what answers there.',
      )

    return { url: url.origin, code: link.code !== undefined, name: nameFrom(url) }
  }).pipe(Effect.withSpan('server check'))

/**
 * Redeems the one-time code for a session token. The token is a credential: it is stored through `secrets.set` and never
 * printed, returned or logged.
 */
const redeem = Effect.fn('server redeem')(function* (options: { readonly url: URL; readonly code: string }) {
  const origin = options.url.origin
  const client = yield* HttpClient.HttpClient
  const request = HttpClientRequest.post(`${origin}/web/login`).pipe(
    // The route accepts a code only from its own origin (a cross-site page must not redeem one it learned).
    HttpClientRequest.setHeader('origin', origin),
    HttpClientRequest.setHeader('accept', 'application/json'),
    HttpClientRequest.bodyJsonUnsafe({ code: options.code }),
  )
  const response = yield* client.execute(request).pipe(Effect.mapError(error => unreachable(origin, error)))
  const body = yield* response.text.pipe(Effect.mapError(error => unreachable(origin, error)))
  if (response.status !== 200) {
    const refusal = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(Refusal))(body))
    return yield* failure(
      refusal === undefined ? `${origin} refused the code with HTTP ${String(response.status)}` : `${origin} refused the code: ${refusal.error}`,
      refusal?.hint ??
        'Run `notre web sign-in` on the server (or read the one-use link `notre serve` printed) and pass its `#login=` code again; a code works once and expires after ten minutes.',
    )
  }
  const redeemed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Redeemed))(body).pipe(
    Effect.mapError(() =>
      failure(
        `${origin} answered something other than a session token`,
        'The server and this command must run the same version; restart `notre serve` and retry.',
      ),
    ),
  )

  return Redacted.make(redeemed.token)
})

/** A `secret:ALIAS` reference, the spelling `secrets.set` answers: a token value never looks like one. */
const referencePattern = /^secret:[A-Za-z_][A-Za-z0-9_]*$/u

/**
 * One read with the given token (`threads.list`, the first thing a paired server is asked) before anything is saved: a
 * token the server refuses is said now, not at the first list. The token is the call's credential and nothing else.
 */
const checkToken = Effect.fn('server token check')(function* (options: { readonly url: URL; readonly token: Redacted.Redacted<string> }) {
  const origin = options.url.origin
  const client = yield* HttpClient.HttpClient
  const request = HttpClientRequest.post(`${origin}/invoke/threads.list`).pipe(
    HttpClientRequest.setHeader('authorization', `Bearer ${Redacted.value(options.token)}`),
    HttpClientRequest.setHeader('accept', 'application/json'),
    HttpClientRequest.bodyJsonUnsafe({}),
  )
  const response = yield* client.execute(request).pipe(
    Effect.timeout('10 seconds'),
    Effect.mapError(error => unreachable(origin, { message: error._tag === 'TimeoutError' ? 'no answer within 10 seconds' : error.message })),
  )
  if (response.status === 401 || response.status === 403)
    return yield* failure(
      `${origin} refused that token`,
      'Copy the token again from where it was made (the deploy environment, or your secret store), then connect again.',
    )
  if (response.status !== 200)
    return yield* failure(
      `${origin} answered HTTP ${String(response.status)} when its threads were read with that token`,
      'Check that the address is the server itself, not a page in front of it; `notre doctor --remote-url <url>` says what answers there.',
    )
})

/** The `paired-servers.servers` value as `config.get` reported it, an absent setting being none. */
const configured = Effect.gen(function* () {
  const kernel = yield* Kernel
  const answer = yield* kernel
    .invokeEncoded('config.get', { key: serversConfigKey })
    .pipe(
      Effect.mapError(error => failure(`the configured servers cannot be read: ${error.message}`, 'Run `notre doctor` to see why the config cannot be read.')),
    )
  const found = yield* Schema.decodeUnknownEffect(ConfigSettings)(answer).pipe(
    Effect.mapError(error => malformed(`config.get answered something else: ${error.message}`)),
  )
  const value = found.settings[0]?.value
  if (value === undefined || value === null) return []
  return yield* Schema.decodeUnknownEffect(ServerList)(value).pipe(Effect.mapError(error => malformed(error.message)))
})

/** Writes the whole list back, or removes the setting when the last server is gone. */
const record = (servers: ReadonlyArray<WebServer>) =>
  Effect.flatMap(Kernel, kernel =>
    servers.length === 0
      ? kernel.invokeEncoded('config.unset', { key: serversConfigKey })
      : kernel.invokeEncoded('config.set', { key: serversConfigKey, value: servers.map(entry => ({ name: entry.name, url: entry.url, token: entry.token })) }),
  ).pipe(
    Effect.asVoid,
    Effect.mapError(error => failure(`the server list could not be written: ${error.message}`, 'Run `notre doctor` to see why the config cannot be written.')),
  )

/** Deletes the token stored for a pairing; `false` when none was there. */
const dropToken = (reference: string) =>
  Effect.flatMap(Kernel, kernel => kernel.invoke(secretsRemove, { alias: reference.replace(/^secret:/u, ''), confirm: true })).pipe(
    Effect.as(true),
    Effect.catchTag('SecretNotFound', () => Effect.succeed(false)),
    Effect.mapError(error => failure(`the stored token could not be deleted: ${error.message}`, 'Run `notre secrets` to see which secret store is ready.')),
  )

/** `servers.add`: redeem the code (or check the given token), store the token, record the server; a bad name, address or token leaves nothing behind. */
export const addServer = (
  input: typeof serversAdd.input.Type,
  /** Reads a `secret:ALIAS` on this machine, for a `token` given as a reference. */
  resolve: (reference: string) => Effect.Effect<string, WebServerFailure>,
) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const link = codeOf(input.url)
    const given = input.token === undefined ? '' : Redacted.value(input.token).trim()
    if (given !== '' && (input.code !== undefined || link.code !== undefined))
      return yield* failure('both a one-time code and a token were given', 'Pass one: --code for a `notre serve`, or --token for a deployed Worker.')
    const code = (input.code === undefined ? undefined : Redacted.value(input.code).trim()) ?? link.code
    if (given === '' && (code === undefined || code.length === 0))
      return yield* failure(
        'no one-time code was given',
        'Run `notre web sign-in` on the server (or read the link `notre serve` printed), then pass its `#login=` code with --code <code>; a deployed Worker takes --token instead.',
      )
    const name = input.name.trim()
    const current = yield* configured
    if (current.some(entry => entry.name === name) && input.replace !== true)
      return yield* failure(`a server is already named ${name}`, `Remove it with \`notre servers remove ${name} --yes\`, or pair it again with --replace.`)
    const url = yield* originOf(link.url)
    const alias = aliasOf(name)
    // Validated before the code is spent and the secret written, so a bad name leaves nothing behind.
    yield* Schema.decodeUnknownEffect(WebServer)({ name, url: url.origin, token: `secret:${alias}` }).pipe(
      Effect.mapError(error =>
        failure(`${name} is not a server name notrecode can store: ${error.message}`, 'Use 1-80 letters, digits, spaces, dots, dashes or underscores.'),
      ),
    )
    // A reference is kept as it is: the person stored it, and `servers.remove` leaves it where it was.
    const reference = referencePattern.test(given) ? given : undefined
    if (reference !== undefined) {
      yield* checkToken({ url, token: Redacted.make(yield* resolve(reference)) })
      yield* Participants.asPartOf('paired-servers')(record([...current.filter(entry => entry.name !== name), { name, url: url.origin, token: reference }]))
      return { name, url: url.origin, reference }
    }
    const token = given === '' ? yield* redeem({ url, code: code ?? '' }) : Redacted.make(given)
    if (given !== '') yield* checkToken({ url, token })
    // From here a cancel waits: a stored token without its entry, or an entry without its token, is half a pairing.
    const stored = yield* Effect.uninterruptible(
      Participants.asPartOf('paired-servers')(kernel.invoke(secretsSet, { value: token, alias, replace: true })).pipe(
        Effect.mapError(error =>
          failure(`the token could not be stored: ${error.message}`, error.hint ?? 'Run `notre secrets` to see which secret store is ready.'),
        ),
        Effect.tap(({ reference }) =>
          Participants.asPartOf('paired-servers')(record([...current.filter(entry => entry.name !== name), { name, url: url.origin, token: reference }])).pipe(
            Effect.tapError(() =>
              current.some(entry => entry.token === reference) ? Effect.void : Effect.ignore(Participants.asPartOf('paired-servers')(dropToken(reference))),
            ),
          ),
        ),
      ),
    )

    return { name, url: url.origin, reference: stored.reference }
  }).pipe(Effect.withSpan('server add'))

/** `servers.remove`: forget the server and delete the token it was paired with, unless another pairing still uses it. */
export const removeServer = (input: typeof serversRemove.input.Type) =>
  Effect.gen(function* () {
    const current = yield* configured
    const found = current.find(entry => entry.name === input.name)
    if (found === undefined)
      return yield* failure(
        `no server is named ${input.name}`,
        current.length === 0 ? 'No server is paired; `notre servers list` prints none.' : `Paired servers: ${current.map(entry => entry.name).join(', ')}.`,
      )
    const preview = { name: found.name, url: found.url, removed: false, token: 'kept' } as const
    if (input.confirm !== true) return preview
    const next = current.filter(entry => entry.name !== found.name)

    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* Participants.asPartOf('paired-servers')(record(next))
        // A token the person stored under their own alias stays theirs; only the one pairing stored is deleted.
        if (next.some(entry => entry.token === found.token) || found.token !== `secret:${aliasOf(found.name)}`) return { ...preview, removed: true }

        return {
          ...preview,
          removed: true,
          token: (yield* Participants.asPartOf('paired-servers')(dropToken(found.token))) ? ('deleted' as const) : ('gone' as const),
        }
      }),
    )
  }).pipe(Effect.withSpan('server remove'))
