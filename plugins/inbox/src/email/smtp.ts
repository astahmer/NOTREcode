import { Duration, Effect, Redacted, Schema, type Scope } from 'effect'
import { Base64 } from 'effect/encoding'
import type { Socket } from 'effect/socket'

/**
 * A minimal SMTP submission client (RFC 5321, STARTTLS per RFC 3207, AUTH PLAIN per RFC 4616): enough to hand one plain
 * text message to the relay a person configured, nothing more. It speaks over an injected `effect/socket` connector, so
 * the plugin core stays host-neutral and a test drives it against an in-process fake server; the Node connector lives
 * in `node.ts`.
 */

/** How the connection is protected: implicit TLS (port 465), STARTTLS after the greeting (587), or none (a local relay). */
export const SmtpSecurity = Schema.Literals(['tls', 'starttls', 'none'])
export type SmtpSecurity = typeof SmtpSecurity.Type

/** Opens one connection; `tls` asks for implicit TLS from the first byte. */
export type SmtpConnect = (input: {
  readonly host: string
  readonly port: number
  readonly tls: boolean
}) => Effect.Effect<Socket.Socket, Socket.SocketError, Scope.Scope>

export interface SmtpServer {
  readonly host: string
  readonly port: number
  readonly security: SmtpSecurity
  readonly username?: string | undefined
  readonly password?: Redacted.Redacted<string> | undefined
}

export interface SmtpMessage {
  readonly from: string
  readonly to: string
  readonly subject: string
  readonly text: string
}

/**
 * The relay refused a step or the connection broke; `step` names the command so the log says where it stopped. `code`
 * is the relay's reply code when it answered one: a 5xx is its final word (RFC 5321 §4.2.1), a 4xx or a broken
 * connection is worth another pass. `settings` marks a refusal this client makes itself because the configured server
 * settings cannot work (a password over a plain connection, STARTTLS the server does not offer). `Smtp.verdict` reads
 * all three.
 */
// audit-justified error-hint: the outbox and the test mail catch it; Settings › Notifications › Email shows its message beside the fields to fix
export class SmtpFailure extends Schema.TaggedError<SmtpFailure>()('SmtpFailure', {
  step: Schema.String,
  message: Schema.String,
  code: Schema.optionalKey(Schema.Int),
  settings: Schema.optionalKey(Schema.Boolean),
}) {}

/**
 * Who a failure is for: `mail` when this one mail can never go (a 5xx at RCPT or DATA, an address that is not one), so
 * it is marked failed; `relay` when the server settings are refused (a 5xx at the greeting, EHLO, STARTTLS, AUTH or
 * MAIL FROM, or settings this client refuses), so every mail would get the same answer and waits for the owner to fix
 * them; `later` for a 4xx, a timeout or a broken connection, tried again on the next pass.
 */
export type SmtpVerdict = 'mail' | 'relay' | 'later'

const decoder = new TextDecoder()

/** A header value on one line: a CR or LF in a title would otherwise start a header of its own. */
const oneLine = (value: string) => value.replace(/[\r\n]+/g, ' ')

/** An address as the envelope carries it: anything that could close the angle brackets or the line is refused. */
const envelopeAddress = (value: string): string | undefined => (/^[^\s<>\r\n]+@[^\s<>\r\n]+$/.test(value) ? value : undefined)

/** A non-ASCII subject as an RFC 2047 encoded word, so an accented title survives any relay. */
const encodeSubject = (subject: string) =>
  // oxlint-disable-next-line no-control-regex -- printable ASCII is the test for "needs no encoding"
  /^[\x20-\x7e]*$/.test(subject) ? subject : `=?UTF-8?B?${Base64.encode(subject)}?=`

/** One dotted-quad IPv4 address as four octets, or `undefined`: a leading zero is refused, as some resolvers read it as octal. */
const ipv4Octets = (text: string): ReadonlyArray<number> | undefined => {
  const parts = text.split('.')
  if (parts.length !== 4 || !parts.every(part => /^(0|[1-9][0-9]{0,2})$/.test(part))) return undefined
  const octets = parts.map(Number)
  return octets.every(octet => octet <= 255) ? octets : undefined
}

/** One IPv6 address as eight 16-bit groups (`::` expanded, a trailing dotted quad read as two), or `undefined`. */
const ipv6Groups = (text: string): ReadonlyArray<number> | undefined => {
  const lastColon = text.lastIndexOf(':')
  const tail = text.slice(lastColon + 1)
  const quad = tail.includes('.') ? ipv4Octets(tail) : undefined
  if (tail.includes('.') && quad === undefined) return undefined
  const head =
    quad === undefined
      ? text
      : `${text.slice(0, lastColon + 1)}${((quad[0] ?? 0) * 256 + (quad[1] ?? 0)).toString(16)}:${((quad[2] ?? 0) * 256 + (quad[3] ?? 0)).toString(16)}`
  const halves = head.split('::')
  if (halves.length > 2) return undefined
  const groupsOf = (half: string | undefined) => (half === undefined || half === '' ? [] : half.split(':'))
  const left = groupsOf(halves[0])
  const right = groupsOf(halves[1])
  const missing = 8 - left.length - right.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined
  const groups = [...left, ...Array.from({ length: halves.length === 1 ? 0 : missing }, () => '0'), ...right]
  return groups.every(group => /^[0-9a-f]{1,4}$/.test(group)) ? groups.map(group => Number.parseInt(group, 16)) : undefined
}

/**
 * Whether a relay host is this machine, where a plain connection never leaves it and a password can travel over it
 * (PR #82 review). Read strictly, so a name never passes for an address: `127.0.0.0/8` as a dotted quad only (a host
 * named `127.0.0.1.nip.io` resolves anywhere), `::1` in any spelling, bracketed or not, an IPv4-mapped `::ffff:127.x.y.z`,
 * and `localhost` in any case with an optional trailing dot. Anything else is another host, and a password goes to it
 * over TLS only.
 */
const loopback = (host: string): boolean => {
  const name = host.trim().toLowerCase()
  if (name === 'localhost' || name === 'localhost.') return true
  const v4 = ipv4Octets(name)
  if (v4 !== undefined) return v4[0] === 127
  const v6 = ipv6Groups(name.startsWith('[') && name.endsWith(']') ? name.slice(1, -1) : name)
  if (v6 === undefined) return false
  const zeroUpTo = (end: number) => v6.slice(0, end).every(group => group === 0)
  if (zeroUpTo(7) && v6[7] === 1) return true
  return zeroUpTo(5) && v6[5] === 0xffff && (v6[6] ?? 0) >> 8 === 127
}

export class Smtp {
  /** Whether a relay host is this machine, the one place a password may travel without TLS: see `loopback`. */
  static readonly loopback = loopback

  /** What a failure says about the mail and the relay: see `SmtpVerdict`. */
  static readonly verdict = (failure: SmtpFailure): SmtpVerdict => {
    if (failure.step === 'address') return 'mail'
    if (failure.settings === true) return 'relay'
    if (failure.code === undefined || failure.code < 500 || failure.code >= 600) return 'later'
    return failure.step === 'rcpt-to' || failure.step === 'data' ? 'mail' : 'relay'
  }

  /** The message as DATA carries it: headers, a blank line, the body with CRLF endings and every leading dot doubled. */
  static readonly render = (message: SmtpMessage & { readonly date: Date; readonly messageId: string }): string => {
    const body = message.text
      .replace(/\r?\n/g, '\r\n')
      .split('\r\n')
      .map(line => (line.startsWith('.') ? `.${line}` : line))
      .join('\r\n')
    return [
      `From: ${oneLine(message.from)}`,
      `To: ${oneLine(message.to)}`,
      `Subject: ${encodeSubject(oneLine(message.subject))}`,
      `Date: ${message.date.toUTCString()}`,
      `Message-ID: <${message.messageId}>`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      'Auto-Submitted: auto-generated',
      '',
      body,
    ].join('\r\n')
  }

  /**
   * How long one submission may take, greeting to QUIT. A relay that accepts the connection and then never answers would
   * otherwise hold the outbox lock forever, and every later mail (and every tap waiting on that lock) with it.
   */
  static readonly defaultTimeout = Duration.minutes(2)

  /** One message, one connection: greeting, EHLO, STARTTLS and AUTH when configured, the envelope, DATA, QUIT. */
  static readonly send = (input: {
    readonly connect: SmtpConnect
    readonly server: SmtpServer
    readonly message: SmtpMessage
    readonly heloName?: string | undefined
    readonly now: Date
    readonly messageId: string
    readonly timeout?: Duration.Input | undefined
    /** Runs right before the message itself is written: from here on, a failure without a reply code may be a mail the relay took. */
    readonly onHandOver?: Effect.Effect<void> | undefined
  }): Effect.Effect<void, SmtpFailure> =>
    Effect.scoped(
      Effect.gen(function* () {
        const { server, message } = input
        const from = envelopeAddress(message.from.replace(/^.*<([^>]+)>\s*$/, '$1'))
        const to = envelopeAddress(message.to)
        if (from === undefined || to === undefined)
          return yield* new SmtpFailure({ step: 'address', message: 'the sender or recipient is not a plain address' })
        if (server.security === 'none' && server.username !== undefined && !loopback(server.host))
          return yield* new SmtpFailure({
            step: 'auth',
            message: `refusing to send a password in the clear to ${server.host}; use security "starttls" or "tls"`,
            settings: true,
          })

        const fail = (step: string) => (error: unknown) => new SmtpFailure({ step, message: error instanceof Error ? error.message : String(error) })
        // `[::1]` is how a URL writes an IPv6 host; a socket takes the address without the brackets.
        const host = /^\[.*\]$/.test(server.host.trim()) ? server.host.trim().slice(1, -1) : server.host
        const socket = yield* input.connect({ host, port: server.port, tls: server.security === 'tls' }).pipe(Effect.mapError(fail('connect')))
        const reader = yield* socket.reader.pipe(Effect.mapError(fail('connect')))
        const writer = yield* socket.writer
        let buffered = ''

        /** One reply: every `NNN-` continuation line, then the `NNN ` line that ends it. */
        const reply = (step: string): Effect.Effect<{ readonly code: number; readonly lines: ReadonlyArray<string> }, SmtpFailure> =>
          Effect.gen(function* () {
            const lines: Array<string> = []
            while (true) {
              const end = buffered.indexOf('\r\n')
              if (end === -1) {
                const chunks = yield* reader.pull.pipe(Effect.mapError(fail(step)))
                for (const chunk of chunks) buffered += typeof chunk === 'string' ? chunk : decoder.decode(chunk)
                continue
              }
              const line = buffered.slice(0, end)
              buffered = buffered.slice(end + 2)
              lines.push(line)
              if (/^\d{3}(?: |$)/.test(line)) return { code: Number(line.slice(0, 3)), lines }
              if (!/^\d{3}-/.test(line)) return yield* new SmtpFailure({ step, message: `unexpected reply line: ${line.slice(0, 80)}` })
            }
          })

        /** Sends one command and insists on the reply class it must get. */
        const command = (step: string, line: string | undefined, accept: ReadonlyArray<number>) =>
          Effect.gen(function* () {
            if (line !== undefined) yield* writer.write(`${line}\r\n`).pipe(Effect.mapError(fail(step)))
            const answer = yield* reply(step)
            if (!accept.includes(answer.code))
              return yield* new SmtpFailure({
                step,
                code: answer.code,
                message: `the relay answered ${answer.lines.at(-1)?.slice(0, 200) ?? String(answer.code)}`,
              })

            return answer
          })

        const helo = `EHLO ${input.heloName ?? 'notrecode.localhost'}`
        yield* command('greeting', undefined, [220])
        let ehlo = yield* command('ehlo', helo, [250])
        if (server.security === 'starttls') {
          if (!ehlo.lines.some(line => /^250[- ]STARTTLS\b/i.test(line)))
            return yield* new SmtpFailure({
              step: 'starttls',
              message: `${server.host} does not offer STARTTLS; set security to "tls" for port 465`,
              settings: true,
            })
          yield* command('starttls', 'STARTTLS', [220])
          buffered = ''
          yield* reader.upgrade({ servername: server.host }).pipe(Effect.mapError(fail('starttls')))
          ehlo = yield* command('ehlo', helo, [250])
        }
        if (server.username !== undefined) {
          const secret = server.password === undefined ? '' : Redacted.value(server.password)
          yield* command('auth', `AUTH PLAIN ${Base64.encode(`\u0000${server.username}\u0000${secret}`)}`, [235])
        }
        yield* command('mail-from', `MAIL FROM:<${from}>`, [250])
        yield* command('rcpt-to', `RCPT TO:<${to}>`, [250, 251])
        yield* command('data', 'DATA', [354])
        const rendered = Smtp.render({ ...message, date: input.now, messageId: input.messageId })
        yield* input.onHandOver ?? Effect.void
        yield* command('data', `${rendered}\r\n.`, [250])
        yield* command('quit', 'QUIT', [221]).pipe(Effect.ignore)
      }),
    ).pipe(
      Effect.timeoutOrElse({
        duration: input.timeout ?? Smtp.defaultTimeout,
        orElse: () =>
          Effect.fail(new SmtpFailure({ step: 'timeout', message: `${input.server.host}:${String(input.server.port)} did not finish the submission in time` })),
      }),
    )
}
