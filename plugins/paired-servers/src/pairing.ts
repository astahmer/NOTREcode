import { Kernel } from '@notrecode/kernel/kernel-service'
import { secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { ServerList, serversConfigKey, WebServer, WebUrl } from '@notrecode/runtime-contracts/servers'
import { Effect, Option, Redacted, Schema } from 'effect'
import { HttpClient, HttpClientRequest } from 'effect/http'
import { WebServerFailure, type serversAdd, type serversCheck } from './contracts.ts'

/**
 * Pairing a remote `notre serve` (`servers.check`, `servers.add`): the one-time code minted on the server (`notre web login`,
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

/** A login link carries its code after `#login=`; a bare address is accepted too, so both `notre web login` shapes work. */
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
        'Run `notre web login` on the server (or read the one-use link `notre serve` printed) and pass its `#login=` code again; a code works once and expires after ten minutes.',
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

/** `servers.add`: redeem the code, store the token, record the server; a bad name or address leaves nothing behind. */
export const addServer = (input: typeof serversAdd.input.Type) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const link = codeOf(input.url)
    const code = input.code?.trim() ?? link.code
    if (code === undefined || code.length === 0)
      return yield* failure(
        'no one-time code was given',
        'Run `notre web login` on the server (or read the link `notre serve` printed), then pass its `#login=` code with --code <code>.',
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
    const token = yield* redeem({ url, code })
    const stored = yield* kernel
      .invoke(secretsSet, { value: token, alias, replace: true })
      .pipe(
        Effect.mapError(error =>
          failure(`the token could not be stored: ${error.message}`, error.hint ?? 'Run `notre secrets` to see which secret store is ready.'),
        ),
      )
    const next = [...current.filter(entry => entry.name !== name), { name, url: url.origin, token: stored.reference }]
    yield* kernel
      .invokeEncoded('config.set', { key: serversConfigKey, value: next.map(entry => ({ name: entry.name, url: entry.url, token: entry.token })) })
      .pipe(
        Effect.mapError(error =>
          failure(`the server list could not be written: ${error.message}`, 'Run `notre doctor` to see why the config cannot be written.'),
        ),
      )

    return { name, url: url.origin, reference: stored.reference }
  }).pipe(Effect.withSpan('server add'))
