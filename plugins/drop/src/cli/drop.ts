import { artifactsGet } from '@notrecode/artifacts/contracts'
import { Caller, type CallerShape, CliFailure, type CommandServices, defineCliCommand, failure, Output, render, renderElement } from '@notrecode/cli-plugin'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { Base64 } from 'effect/encoding'
import { Effect, FileSystem, Path, Record, Redacted, Result, Schema, Stdio, Stream } from 'effect'
import { Prompt } from 'effect/cli'
import {
  type Drop,
  dropAccept,
  dropDecline,
  dropKeysGet,
  dropList,
  dropOpen,
  dropRevoke,
  dropSend,
  dropTargets,
  dropWatch,
  type OpenedDrop,
  type Payload,
  type Target,
  type TargetCandidate,
} from '../contracts.ts'
import { DropCryptoLayer, seal } from '../seal.ts'
import { DropOptions } from '../settings.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** The defaults a send is refused against before any call; the server enforces the installation's own on top. */
const defaults = Schema.decodeUnknownSync(DropOptions)({})

/** A drop id's base32 alphabet, byte for byte as the plugin encodes it: a sealing client picks its own row id. */
const dropIdAlphabet = '0123456789abcdefghjkmnpqrstvwxyz'

const dropsBase32 = (bytes: Uint8Array): string => [...bytes].map(byte => dropIdAlphabet[byte & 31] ?? '0').join('')

const fileNameOf = (name: string) => name.split(/[\\/]/u).pop() ?? name

const mediaTypeOf = (name: string): string | undefined => {
  const extension = name.toLowerCase().split('.').pop() ?? ''
  switch (extension) {
    case 'txt':
    case 'log':
      return 'text/plain'
    case 'json':
      return 'application/json'
    case 'md':
      return 'text/markdown'
    case 'png':
      return 'image/png'
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'pdf':
      return 'application/pdf'
    default:
      return undefined
  }
}

const describeTarget = (target: Target): string => {
  switch (target.kind) {
    case 'participant':
      return `${target.participant} (in ${target.thread})`
    case 'device':
      return target.deviceId
    case 'peer':
      return target.participant === undefined ? target.installation : `${target.participant} (on ${target.installation})`
    case 'channel':
      return `${target.address} (${target.channel})`
    case 'server':
      return target.server
    case 'self':
      return 'you'
  }
}

const candidateLine = (candidate: TargetCandidate, ids: ReadonlyArray<string>): string =>
  [
    String(ids.indexOf(describeTarget(candidate.target)) + 1),
    candidate.label,
    candidate.target.kind,
    candidate.online === null ? 'not checked' : candidate.online ? 'online' : 'away',
    candidate.secretCapable ? 'secret' : 'no-secret',
  ].join('\t')

/**
 * The target a name picks: an exact label or kind-qualified name, then a unique case-insensitive match. A name that
 * matches several candidates is a refusal listing them, never a guess.
 */
const pickTarget = (targets: ReadonlyArray<TargetCandidate>, name: string, thread: string | undefined) => {
  const inThread = thread === undefined ? targets : targets.filter(candidate => candidate.target.kind === 'participant' && candidate.target.thread === thread)
  const lowered = name.toLowerCase()
  const exact = inThread.filter(candidate => candidate.label === name || describeTarget(candidate.target) === name)
  const matches = exact.length > 0 ? exact : inThread.filter(candidate => candidate.label.toLowerCase() === lowered)
  const chosen = matches[0]
  if (matches.length > 1 || chosen === undefined) {
    const ids = inThread.map(each => describeTarget(each.target))
    const lines = inThread.map(candidate => candidateLine(candidate, ids))
    return Effect.fail(
      failure(
        chosen === undefined ? `no target named "${name}"` : `"${name}" names ${matches.length} targets`,
        inThread.length === 0
          ? 'No target is reachable yet: pair your other machine with `notre servers add`, a phone with `notre pair`, or drop into a thread you can queue on.'
          : `Name one of:\n${lines.join('\n')}`,
        'invalid_value',
      ),
    )
  }
  return Effect.succeed(chosen)
}

/** The whole of stdin: a text drop, a secret typed into a pipe, or a file's bytes with `-`. `--` ends the options only. */
const readStdin = Effect.fn('stdin read')(function* (takeAll: boolean) {
  const stdio = yield* Stdio.Stdio
  const text = yield* Stream.mkString(Stream.decodeText(stdio.stdin)).pipe(
    Effect.mapError(() => failure('stdin could not be read', 'Pipe the text in (`printf %s /etc/hosts | notre drop send phone -`).')),
  )

  if (takeAll) return text
  return text.endsWith('\n') ? (text.endsWith('\r\n') ? text.slice(0, -2) : text.slice(0, -1)) : text
})

/** A secret: a masked prompt on a terminal, stdin otherwise. Never a flag, which would put it in `ps` and the shell history. */
const noSecret = failure(
  'no secret was given',
  'Run it on a terminal and type the secret at the hidden prompt, or pipe it (`printf %s "$KEY" | notre drop send phone --secret`).',
)

const readSecret = Effect.fn('secret read')(function* () {
  const stdio = yield* Stdio.Stdio
  const terminal = yield* stdio.stdinIsTerminal
  if (!terminal) {
    const typed = yield* readStdin(false)
    if (typed.length === 0) return yield* noSecret
    return Redacted.make(typed)
  }
  const typed = yield* Prompt.run(Prompt.Password({ message: 'Secret (hidden):' })).pipe(Effect.catchTag('QuitError', () => Effect.fail(noSecret)))
  if (Redacted.value(typed).length === 0) return yield* noSecret

  return typed
})

/**
 * The failure that means this installation has the drop plugin off, in the words the CLI's own no-boot guard used for the
 * hand-written command: a contributed command answers for its own plugin, and the kernel's `UnknownOperation` is the one
 * answer a person must never read. Every other `not_found` (a drop id that names nothing) is the command's own.
 */
const dropUnavailable = (error: unknown) => error instanceof CliFailure && error.code === 'not_found' && error.message.includes('UnknownOperation')

const pluginOff = failure(
  'the drop plugin is built in and disabled, so notre drop is not a command',
  'Enable it: notre plugins enable drop. See what it does: notre plugins info drop.',
  'unknown_command',
)

/** One drop command's body with the caller: the profile's caller, and never the kernel's operation id in a person's face. */
const withDrop = Effect.fn('drop with')(function* <A, E extends { readonly _tag: string }>(use: (caller: CallerShape) => Effect.Effect<A, E, CommandServices>) {
  const caller = yield* Caller
  return yield* use(caller).pipe(Effect.catchIf(dropUnavailable, () => Effect.fail(pluginOff)))
})

export interface DropSendOptions {
  readonly target: string
  /** A file path, or `-` for stdin. */
  readonly source: string | undefined
  /** The words of `--text`: a text drop with no file argument. */
  readonly text: string | undefined
  readonly secret: boolean
  readonly note: string | undefined
  readonly ttlSeconds: number | undefined
  readonly thread: string | undefined
}

/**
 * One send carries one payload: a file argument, the words of `--text`, a secret, or stdin. Two at once is refused
 * before anything is read or called, so a mistyped file name never goes out as the text of `--text`.
 */
export const checkPayloadFlags = Effect.fn('payload flags')(function* (options: Pick<DropSendOptions, 'source' | 'text' | 'secret'>) {
  if (options.secret && options.source !== undefined)
    return yield* failure(
      'a secret is typed, never read from a file',
      'Run `notre drop send <target> --secret` with the secret at the prompt or on stdin; a file becomes a `file` drop.',
      'invalid_value',
    )
  if (options.text === undefined) return
  if (options.source !== undefined)
    return yield* failure(
      `a file (${options.source}) and --text are two payloads, and one send carries one`,
      'Send the file with `notre drop send <target> <file>`, or the words with `notre drop send <target> --text "<words>"`.',
      'invalid_value',
    )
  if (options.secret)
    return yield* failure(
      '--text and --secret are two payloads, and one send carries one',
      'A secret is typed at the prompt: `notre drop send <target> --secret`.',
      'invalid_value',
    )
  if (options.text.length === 0)
    return yield* failure('--text is empty, so nothing was sent', 'Give the words: `notre drop send <target> --text "ABCD-EFGH"`.', 'invalid_value')
})

/** Refuses an oversize file from its metadata alone: the check costs no read and happens before any call. */
const checkSize = Effect.fn('size check')(function* (source: string | undefined, maxBytes: number) {
  if (source === undefined || source === '-') return
  const fs = yield* FileSystem.FileSystem
  const info = yield* fs
    .stat(source)
    .pipe(Effect.mapError(() => failure(`cannot read ${source}`, 'Check the path and its permissions, then retry with an existing file.')))
  if (Number(info.size) > maxBytes)
    return yield* failure(
      `${source} is ${info.size} bytes, above this installation’s ${maxBytes}-byte drop limit`,
      'Send a smaller file, or raise `drop.maxBytes` in Settings › Plugins › Drop.',
      'invalid_value',
    )
})

/** The payload the source names: stdin text, a file read here (so `--remote-url` works), or the typed secret. */
const payloadOf = Effect.fn('payload of')(function* (options: DropSendOptions, maxBytes: number) {
  const stdio = yield* Stdio.Stdio
  if (options.secret) return { kind: 'secret' as const, value: yield* readSecret() }
  if (options.text !== undefined) return { kind: 'text' as const, text: options.text }
  if (options.source === undefined) {
    const terminal = yield* stdio.stdinIsTerminal
    if (terminal)
      return yield* failure(
        'nothing to send',
        'Name a file or `-` for stdin (`notre drop send phone ./build.log`, `git log | notre drop send phone -`), `--text "words"`, or `--secret` for a secret.',
        'missing_required',
      )
    const text = yield* readStdin(false)
    if (text.length === 0) return yield* failure('stdin was empty, so nothing was sent', 'Pipe the text in, or name a file to send.')
    return { kind: 'text' as const, text }
  }
  if (options.source === '-') return { kind: 'text' as const, text: yield* readStdin(false) }
  // The bytes are read here, before any call, so an oversize file never reaches the wire.
  const fs = yield* FileSystem.FileSystem
  const bytes = yield* fs
    .readFile(options.source)
    .pipe(
      Effect.mapError(() =>
        failure(`cannot read ${options.source}`, 'Check the path and its permissions, then retry; the target can also take a file name with `--file`.'),
      ),
    )
  if (bytes.length > maxBytes)
    return yield* failure(
      `${options.source} is ${bytes.length} bytes, above this installation’s ${maxBytes}-byte drop limit`,
      'Send a smaller file, or raise `drop.maxBytes` in Settings › Plugins › Drop.',
      'invalid_value',
    )

  const name = fileNameOf(options.source)
  return { kind: 'file' as const, base64: Base64.encode(bytes), name, mediaType: mediaTypeOf(name) }
})

/** The sealed envelope a secret becomes for this recipient, or the refusal that says why it cannot be sealed. */
const sealedPayloadOf = (options: {
  readonly secret: string
  readonly recipient: string
  readonly key: string
  readonly dropId: string
  readonly expiresAt: number
}) =>
  seal({
    recipientKey: options.key,
    header: { v: 1, dropId: options.dropId, recipient: options.recipient, kind: 'secret', expiresAt: options.expiresAt },
    plaintext: new TextEncoder().encode(options.secret),
  }).pipe(
    Effect.provide(DropCryptoLayer),
    Effect.mapError(error => failure(error.message, error.hint, 'operation_failed')),
  )

/** The bare form and `notre drop send`: one code path, so `--help` lists both once and both refuse the same way. */
const sendDrop = (options: DropSendOptions) =>
  withDrop(caller =>
    Effect.gen(function* () {
      const out = yield* Output
      const limit = defaults.maxBytes ?? 20 * 1024 * 1024
      // Two payloads, or a secret named as a file, are refused before anything is read or called.
      yield* checkPayloadFlags(options)
      yield* checkSize(options.source, limit)
      // The target next: a name that matches nothing fails before stdin is taken.
      const candidates = yield* caller.invoke(dropTargets, options.thread === undefined ? {} : { thread: options.thread })
      const chosen = yield* pickTarget(candidates.targets, options.target, options.thread)
      const read = yield* payloadOf(options, limit)
      let payload: Payload
      if (read.kind === 'text') payload = { kind: 'text', text: read.text }
      else if (read.kind === 'secret') payload = { kind: 'secret', ref: 'secret:UNSEALED' }
      else if (read.mediaType === undefined) payload = { kind: 'file', base64: read.base64, name: read.name }
      else payload = { kind: 'file', base64: read.base64, name: read.name, mediaType: read.mediaType }
      let dropId: string | undefined
      let expiresAt: number | undefined
      if (read.kind === 'secret') {
        const found = yield* caller.invoke(dropKeysGet, { target: chosen.target })
        if (found.key === null)
          return yield* failure(
            `${chosen.label} has no key for a secret`,
            'Open NOTREcode once on that device so it registers a key, then retry; a text or a file always goes through.',
          )
        // The row id and expiry are chosen here so the sealed header carries them: the server keeps a box it cannot open.
        dropId = `drp_${dropsBase32(crypto.getRandomValues(new Uint8Array(16)))}`
        const ttl = options.ttlSeconds ?? defaults.ttlSeconds ?? 86_400
        expiresAt = WallClock.currentTimeMillis() + ttl * 1_000
        payload = {
          kind: 'secret',
          envelope: yield* sealedPayloadOf({ secret: Redacted.value(read.value), recipient: found.participant, key: found.key, dropId, expiresAt }),
        }
      }
      const present = Record.filter(
        { note: options.note, ttlSeconds: options.ttlSeconds, id: dropId, expiresAt, thread: options.thread },
        value => value !== undefined,
      )
      const result = yield* caller.invoke(dropSend, { target: chosen.target, payload, ...present })
      yield* render(
        result,
        out.line(`${result.drop.id}\t${result.drop.kind}\t${chosen.label}\t${result.drop.status}\t${new Date(result.drop.expiresAt).toISOString()}`),
      )
    }),
  )

const formatDrop = (drop: Drop) =>
  [drop.id, drop.kind, drop.status, drop.name ?? '-', drop.size, drop.from, drop.risky ? 'risky' : '-', new Date(drop.expiresAt).toISOString()].join('\t')

const listDrops = (options: { readonly box: 'inbox' | 'outbox'; readonly limit: number | undefined }) =>
  withDrop(caller =>
    Effect.gen(function* () {
      const out = yield* Output
      const input = options.limit === undefined ? { box: options.box } : { box: options.box, limit: options.limit }
      const page = yield* caller.invoke(dropList, input)
      yield* render(
        page,
        page.drops.length === 0
          ? Effect.forEach(
              presentation.emptyState({
                subject: `the ${options.box} holds no drops in this installation`,
                next: { command: 'notre drop send <target> <file>', why: 'sends one' },
              }),
              line => out.line(line),
              { discard: true },
            )
          : Effect.forEach(page.drops, drop => out.line(formatDrop(drop)), { discard: true }),
      )
    }),
  )

const listTargets = (options: { readonly query: string | undefined; readonly thread: string | undefined; readonly limit: number | undefined }) =>
  withDrop(caller =>
    Effect.gen(function* () {
      const out = yield* Output
      const query = Record.filter(options, value => value !== undefined)
      const page = yield* caller.invoke(dropTargets, query)
      const ids = page.targets.map(candidate => describeTarget(candidate.target))
      yield* render(
        page,
        page.targets.length === 0
          ? Effect.forEach(
              presentation.emptyState({
                subject: 'no drop targets in this installation',
                next: { command: 'notre pair', why: 'pairs a phone or a laptop' },
              }),
              line => out.line(line),
              { discard: true },
            )
          : Effect.forEach(page.targets, candidate => out.line(candidateLine(candidate, ids)), { discard: true }),
      )
    }),
  )

const openDrop = (options: { readonly id: string; readonly save: string | undefined; readonly force: boolean }) =>
  withDrop(caller =>
    Effect.gen(function* () {
      const out = yield* Output
      const opened: OpenedDrop = yield* caller.invoke(dropOpen, { id: options.id })
      if (opened.payload.kind === 'text') {
        yield* render(opened, out.line(opened.payload.text))
        return
      }
      if (opened.payload.kind === 'secret') {
        // The envelope goes to stdout so a script can decrypt it locally; the value is never printed here.
        yield* render(opened, out.line(JSON.stringify(opened.payload.envelope)))
        return
      }
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = options.save ?? '.'
      const file = path.join(directory, opened.payload.name)
      if (!options.force && (yield* fs.exists(file)))
        return yield* failure(`${file} already exists`, 'Re-run with `--force` to overwrite it, or `--save <dir>` to write it elsewhere.', 'invalid_value')
      const stored = yield* caller.invoke(artifactsGet, { id: opened.payload.artifact, include: 'base64' })
      if (stored.base64 === null)
        return yield* failure(
          `the bytes of ${opened.payload.artifact} could not be read`,
          'The artifact store may have pruned them; `notre drop list --box inbox` shows the drop’s expiry.',
        )
      yield* fs
        .writeFile(file, Base64.decode(stored.base64).pipe(Result.getOrThrow))
        .pipe(Effect.mapError(() => failure(`cannot write ${file}`, 'Check the folder exists and is writable, or pass `--save <dir>`.')))
      yield* render(opened, out.line(`${file}\t${opened.payload.size} bytes${opened.payload.risky ? '\trisky: do not open it by itself' : ''}`))
    }),
  )

/** `notre drop watch`: the pending inbox, then one line per arrival. */
const watchDrops = () =>
  withDrop(caller =>
    Effect.gen(function* () {
      const out = yield* Output
      yield* caller.stream(dropWatch, {}).pipe(
        Stream.runForEach(event =>
          renderElement(
            event,
            Effect.forEach(event.drops, drop => out.line(`${event.kind}\t${formatDrop(drop)}`), { discard: true }),
          ),
        ),
      )
    }),
  )

const acceptDrop = (options: { readonly id: string; readonly alias: string | undefined }) =>
  withDrop(caller =>
    Effect.gen(function* () {
      const out = yield* Output
      const input = options.alias === undefined ? { id: options.id, confirm: true as const } : { id: options.id, confirm: true as const, alias: options.alias }
      const result = yield* caller.invoke(dropAccept, input)
      yield* render(result, out.line(`${result.reference}\t${result.store}\t${result.location}`))
    }),
  )

const declineDrop = (options: { readonly id: string }) =>
  withDrop(caller =>
    Effect.gen(function* () {
      const out = yield* Output
      const result = yield* caller.invoke(dropDecline, { id: options.id, confirm: true as const })
      yield* render(result, out.line(`${result.drop.id}\t${result.drop.status}`))
    }),
  )

const revokeDrop = (options: { readonly id: string }) =>
  withDrop(caller =>
    Effect.gen(function* () {
      const out = yield* Output
      const result = yield* caller.invoke(dropRevoke, { id: options.id, confirm: true as const })
      yield* render(result, out.line(`${result.drop.id}\t${result.drop.status}`))
    }),
  )

const text = (description: string) => Schema.optionalKey(Schema.String.annotate({ description }))
const integer = (description: string) => Schema.optionalKey(Schema.Int.annotate({ description }))
const toggle = (description: string) => Schema.optionalKey(Schema.Boolean.annotate({ description }))

const targetDescription = 'A target from `notre drop targets`: one of your machines by name, a device, a person in a thread, or another installation.'
const file = text('The file to send, or `-` for stdin. Omitted on a terminal, nothing is sent; omitted in a pipe, stdin is the text. Not with `--text`.')
const sendFlags = Schema.Struct({
  text: text('The words to send as a text drop, in one argument: `--text "ABCD-EFGH"`. It takes no file: name the file as the second argument instead.'),
  secret: toggle('Send a secret: typed at a hidden prompt or piped on stdin, never as an argument, and sealed before it leaves this machine.'),
  note: text('One line the recipient sees in the notification (never the payload).'),
  ttl: integer('Seconds before the drop expires (60 to 604800; default from `drop.ttlSeconds`).'),
  thread: text('Only look for the target in this thread.'),
})
/**
 * What `notre drop` with no verb does: send, with every target still to be named. It takes no argument, so `notre drop lsit`
 * stays the parser's unknown subcommand (it names the verb meant) and the group's own help lists the verbs only.
 */
export const overview = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({}),
  run: () => sendDrop({ target: '', source: undefined, text: undefined, secret: false, note: undefined, ttlSeconds: undefined, thread: undefined }),
})

export const send = defineCliCommand({
  args: Schema.Struct({ target: Schema.String.annotate({ description: targetDescription }), file }),
  flags: sendFlags,
  run: ({ args, flags }) =>
    sendDrop({
      target: args.target,
      source: args.file,
      text: flags.text,
      secret: flags.secret === true,
      note: flags.note,
      ttlSeconds: flags.ttl,
      thread: flags.thread,
    }),
})

export const targets = defineCliCommand({
  args: Schema.Struct({ query: text('Filter by label or id.') }),
  flags: Schema.Struct({ thread: text('Only the people of this thread.'), limit: integer('How many candidates at most (1 to 200).') }),
  run: ({ args, flags }) => listTargets({ query: args.query, thread: flags.thread, limit: flags.limit }),
})

export const list = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({
    box: Schema.optionalKey(Schema.Literals(['inbox', 'outbox']).annotate({ description: '`inbox` (default) is what arrived, `outbox` what you sent.' })),
    limit: integer('How many rows at most (1 to 200).'),
  }),
  run: ({ flags }) => listDrops({ box: flags.box ?? 'inbox', limit: flags.limit }),
})

export const open = defineCliCommand({
  args: Schema.Struct({ id: Schema.String.annotate({ description: 'Drop id from `notre drop list`.' }) }),
  flags: Schema.Struct({
    save: text('Folder a file drop is written to (default: this one).'),
    force: toggle('Overwrite an existing file.'),
  }),
  run: ({ args, flags }) => openDrop({ id: args.id, save: flags.save, force: flags.force === true }),
})

export const watch = defineCliCommand({ args: Schema.Struct({}), flags: Schema.Struct({}), run: () => watchDrops() })

export const accept = defineCliCommand({
  args: Schema.Struct({ id: Schema.String.annotate({ description: 'Drop id of the secret to store.' }) }),
  flags: Schema.Struct({ alias: text('Secret alias to store it under (letters, digits and underscore).') }),
  run: ({ args, flags }) => acceptDrop({ id: args.id, alias: flags.alias }),
})

export const decline = defineCliCommand({
  args: Schema.Struct({ id: Schema.String.annotate({ description: 'Drop id to decline.' }) }),
  flags: Schema.Struct({}),
  run: ({ args }) => declineDrop({ id: args.id }),
})

export const revoke = defineCliCommand({
  args: Schema.Struct({ id: Schema.String.annotate({ description: 'Drop id you sent, not yet opened.' }) }),
  flags: Schema.Struct({}),
  run: ({ args }) => revokeDrop({ id: args.id }),
})
