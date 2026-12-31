import { type CallerShape, type CliFailure, Caller, CliSettings, Confirm, defineCliCommand, failure, Output, render } from '@notrecode/cli-plugin'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { ServerAddress, ServerList, serversConfigKey, type WebServer } from '@notrecode/runtime-contracts/servers'
import { Effect, Redacted, Schema, type Types } from 'effect'
import { serversAdd, serversRemove } from '../contracts.ts'

/**
 * `notre servers`: pairing a remote `notre serve` into this installation's own setting. A one-time code minted on the server
 * (`notre web sign-in`, or the link `notre serve` prints) becomes a token stored through the secret store and recorded in
 * `paired-servers.servers` — the same entries `web.servers` lists and `web.open` signs into, so a server paired here also shows
 * in the web UI. The setting and those operations are this plugin's, which is why the commands are too.
 */

/**
 * `config.get`'s answer, decoded here: the commands name the operations they call instead of depending on the config
 * plugin's package, which the runtime depends on in turn and would close a cycle through this plugin.
 */
const ConfigSettings = Schema.Struct({ settings: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Json })) })

/** The terminal's columns, or the 80 these screens are drawn at when nothing reported a width. */
const widthOf = (settings: { readonly width?: number | undefined }) => (settings.width === undefined || settings.width <= 0 ? 80 : settings.width)

const malformed = (reason: string) =>
  failure(
    `the configured servers are not a list of {name, url, token}: ${reason}`,
    `Fix ${serversConfigKey} with \`notre config set ${serversConfigKey} '[]'\`, then pair the server again with \`notre servers add <name> <url> --code <code>\`.`,
    'config_invalid',
  )

/** A value read back from `config.get`: an absent or null setting is an empty list, anything else is decoded strictly. */
const decodeServers = (value: Schema.Json | null | undefined): Effect.Effect<ReadonlyArray<WebServer>, CliFailure> => {
  if (value === undefined || value === null) return Effect.succeed([])
  return Schema.decodeUnknownEffect(ServerList)(value).pipe(Effect.mapError(error => malformed(error.message)))
}

/** The `paired-servers.servers` value as `config.get` reported it, an absent setting being none. */
const configured = (caller: CallerShape): Effect.Effect<ReadonlyArray<WebServer>, CliFailure> =>
  caller.invokeEncoded('config.get', { key: serversConfigKey }).pipe(
    Effect.flatMap(answer =>
      Schema.decodeUnknownEffect(ConfigSettings)(answer).pipe(Effect.mapError(error => malformed(`config.get answered something else: ${error.message}`))),
    ),
    Effect.flatMap(found => decodeServers(found.settings[0]?.value)),
  )

const add = Effect.fn('paired-servers add')(function* (options: {
  readonly name: string
  /** The address `notre serve` printed, or its whole `#login=` link. */
  readonly url: string
  readonly code: string | undefined
  readonly token: string | undefined
  readonly replace: boolean
}) {
  const caller = yield* Caller
  const out = yield* Output
  // A token typed on the command line stays in the shell's history: the command takes only where it is stored.
  if (options.token !== undefined && !/^secret:[A-Za-z_][A-Za-z0-9_]*$/u.test(options.token))
    return yield* failure(
      '--token takes the secret:ALIAS a token is stored under, not the token itself',
      'Store it first with `notre secrets set <ALIAS>` (it reads the value from a masked prompt), then pass --token secret:<ALIAS>.',
    )
  const request: Types.Mutable<typeof serversAdd.input.Type> = { name: options.name, url: options.url }
  if (options.code !== undefined) request.code = Redacted.make(options.code)
  if (options.token !== undefined) request.token = Redacted.make(options.token)
  if (options.replace) request.replace = true
  const paired = yield* caller.invokeTyped(serversAdd, request).pipe(Effect.catchTag('WebServerFailure', error => failure(error.message, error.hint)))
  yield* render(
    paired,
    Effect.gen(function* () {
      yield* out.line(`paired ${paired.name} · ${paired.url}`)
      yield* out.status(`token stored as ${paired.reference}; use it with \`--server ${paired.name}\``)
    }),
  )
})

/**
 * The addresses two or more names resolve to, each with the names sorted: a server paired twice (the same address pasted
 * with and without its trailing slash) stays two entries — the two may hold different permissions — so the read says
 * which flag chooses between them instead of picking one. JSON is unchanged: this is what a person reads, not a field.
 */
const sharedAddresses = (servers: ReadonlyArray<WebServer>): ReadonlyArray<{ readonly address: string; readonly names: ReadonlyArray<string> }> => {
  const groups: Array<{ address: string; names: Array<string> }> = []
  for (const entry of servers) {
    const group = groups.find(candidate => ServerAddress.same(candidate.address, entry.url))
    if (group === undefined) groups.push({ address: entry.url, names: [entry.name] })
    else group.names.push(entry.name)
  }
  return groups
    .filter(group => group.names.length > 1)
    .map(group => ({ address: group.address.replace(/\/+$/u, ''), names: [...group.names].sort((left, right) => left.localeCompare(right)) }))
}

const list = Effect.fn('paired-servers list')(function* () {
  const caller = yield* Caller
  const out = yield* Output
  const servers = yield* configured(caller)
  yield* render(
    { servers: servers.map(entry => ({ name: entry.name, url: entry.url })) },
    Effect.gen(function* () {
      // One column per name and the address whole beside it: a tab has no width, so a tab-separated row never lined
      // up on a terminal, and a URL is the one value a person copies out of this read.
      const lines =
        servers.length === 0
          ? presentation.emptyState({
              subject: 'no server is paired',
              scope: 'on this installation',
              next: { command: '`notre servers add`', why: 'the `#login=` code `notre web sign-in` printed' },
            })
          : presentation.keyValues(
              servers.map(entry => ({ key: entry.name, value: entry.url })),
              { width: widthOf(yield* CliSettings) },
            )
      yield* Effect.forEach(lines, line => out.line(line), { discard: true })
      // After the rows: a name is chosen with `--server`, and neither name nor its token changes here.
      yield* Effect.forEach(
        sharedAddresses(servers),
        shared => out.status(`warning: ${shared.address} is paired as ${shared.names.join(', ')}; use --server <name> to choose.`),
        { discard: true },
      )
    }),
  )
})

const remove = Effect.fn('paired-servers remove')(function* (options: { readonly name: string; readonly yes: boolean }) {
  const caller = yield* Caller
  const ask = yield* Confirm
  const out = yield* Output
  const current = yield* configured(caller)
  const found = current.find(entry => entry.name === options.name)
  if (found === undefined)
    return yield* failure(
      `no server is named ${options.name}`,
      current.length === 0 ? 'No server is paired; `notre servers list` prints none.' : `Paired servers: ${current.map(entry => entry.name).join(', ')}.`,
      'not_found',
    )
  const accepted = yield* ask({
    yes: options.yes,
    question: `Remove ${options.name} (${found.url}) and delete its stored token?`,
    unattended: {
      message: `removing ${options.name} needs --yes when nobody can be asked (stdin is not a terminal, or --json)`,
      hint: `Run \`notre servers remove ${options.name} --yes\` to remove it and delete its token.`,
    },
  })
  if (!accepted) return yield* failure(`${options.name} was not removed`, 'Nothing changed. Run the command again when you want it gone.')
  const removed = yield* caller
    .invokeTyped(serversRemove, { name: options.name, confirm: true })
    .pipe(Effect.catchTag('WebServerFailure', error => failure(error.message, error.hint)))
  // `gone` means the secret was already deleted: the server is forgotten either way, and the line says which happened.
  const token = { deleted: '; its token is deleted', kept: '; its token is still referenced by another server', gone: '; its token was already gone' }
  yield* render({ name: options.name, removed: true }, out.line(`removed ${options.name}${token[removed.token]}`))
})

/** `notre servers add <name> <url> --code <code>` (or `--token secret:ALIAS` for a deployed Worker): pair the server and record it. */
export const addCommand = defineCliCommand({
  args: Schema.Struct({
    name: Schema.String.annotate({ description: 'The name `--server <name>` uses (1-80 letters, digits, dots, dashes, underscores).' }),
    url: Schema.String.annotate({ description: 'The address `notre serve` printed, or its whole `#login=` link.' }),
  }),
  flags: Schema.Struct({
    code: Schema.optionalKey(Schema.String.annotate({ description: 'The one-time code from `notre web sign-in`; omit it when <url> is the link itself.' })),
    token: Schema.optionalKey(
      Schema.String.annotate({
        description: 'Instead of a code: secret:ALIAS, where the token a deployed Worker was made with is stored (`notre secrets set <ALIAS>`).',
      }),
    ),
    replace: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Pair a name that is already configured again, replacing its token.' })),
  }),
  run: ({ args, flags }) => add({ name: args.name, url: args.url, code: flags.code, token: flags.token, replace: flags.replace ?? false }),
})

/** `notre servers list`: the servers this installation knows, their addresses, never their tokens. */
export const listCommand = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({}),
  run: () => list(),
})

/** `notre servers remove <name> --yes`: forget the server and delete the secret its token lived in. */
export const removeCommand = defineCliCommand({
  args: Schema.Struct({ name: Schema.String.annotate({ description: 'The server name `notre servers list` prints.' }) }),
  flags: Schema.Struct({
    yes: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Approve every parked tool call without asking.' })),
  }),
  run: ({ args, flags }) => remove({ name: args.name, yes: flags.yes ?? false }),
})
