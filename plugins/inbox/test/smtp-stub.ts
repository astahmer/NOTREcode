import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { Effect, Queue, type Scope } from 'effect'
import { Base64 } from 'effect/encoding'
import type { Socket } from 'effect/socket'

/** One message the fake relay accepted: its envelope, the AUTH user it logged in as, and the DATA as written. */
export interface ReceivedMail {
  readonly from: string
  readonly to: ReadonlyArray<string>
  readonly user: string | undefined
  readonly data: string
}

/** The replies the fake relay gives instead of accepting, while set; a test flips them to make the relay refuse. */
interface RelayRefusal {
  /** The reply RCPT gets instead of `250` while set, e.g. `550 5.1.1 mailbox unavailable` (for good) or `451 ...` (for now). */
  rcpt: string | undefined
  /** The reply AUTH gets instead of `235`, e.g. `535 5.7.8 authentication failed`: the relay refuses the server settings. */
  auth?: string | undefined
  /** The reply MAIL FROM gets instead of `250`, e.g. `550 5.7.1 sender not allowed`: the configured sender is refused. */
  mail?: string | undefined
  /** The relay takes the message, then closes the connection instead of answering: the client cannot know it was taken. */
  hangUpAfterData?: boolean | undefined
}

const decoder = new TextDecoder()

/**
 * An in-process SMTP relay for tests: it greets, answers EHLO with AUTH PLAIN, takes the envelope and DATA, and records
 * every accepted message. No real mail provider is ever reached; the client under test only knows a host and a port.
 */
export const makeSmtpStub: Effect.Effect<
  {
    readonly port: number
    readonly next: Effect.Effect<ReceivedMail>
    readonly received: Array<ReceivedMail>
    readonly refuse: RelayRefusal
    /** Every envelope opened (`MAIL FROM`), taken or refused, and every connection: how a test sees whether a refused mail is tried again. */
    readonly attempts: { count: number; sessions: number }
  },
  unknown,
  Scope.Scope
> = Effect.gen(function* () {
  const server = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 })
  const arrivals = yield* Queue.unbounded<ReceivedMail>()
  const received: Array<ReceivedMail> = []
  const refuse: RelayRefusal = { rcpt: undefined }
  const attempts = { count: 0, sessions: 0 }

  const session = (socket: Socket.Socket) =>
    Effect.scoped(
      Effect.gen(function* () {
        const reader = yield* socket.reader
        const writer = yield* socket.writer
        const say = (line: string) => writer.write(`${line}\r\n`)
        let buffered = ''
        let inData = false
        let from = ''
        let to: Array<string> = []
        let user: string | undefined
        attempts.sessions += 1
        yield* say('220 fake-relay ESMTP ready')
        while (true) {
          const chunks = yield* reader.pull
          for (const chunk of chunks) buffered += typeof chunk === 'string' ? chunk : decoder.decode(chunk)
          while (true) {
            if (inData) {
              const end = buffered.indexOf('\r\n.\r\n')
              if (end === -1) break
              const data = buffered.slice(0, end)
              buffered = buffered.slice(end + 5)
              inData = false
              const mail = { from, to, user, data }
              received.push(mail)
              yield* Queue.offer(arrivals, mail)
              if (refuse.hangUpAfterData === true) return
              yield* say('250 2.0.0 queued')
              continue
            }
            const end = buffered.indexOf('\r\n')
            if (end === -1) break
            const line = buffered.slice(0, end)
            buffered = buffered.slice(end + 2)
            const verb = line.slice(0, 4).toUpperCase()
            if (verb === 'EHLO') yield* say('250-fake-relay').pipe(Effect.andThen(say('250 AUTH PLAIN')))
            else if (verb === 'AUTH' && refuse.auth !== undefined) yield* say(refuse.auth)
            else if (verb === 'AUTH') {
              const [, user_] = Base64.decodeString(line.split(' ')[2] ?? '')
                .pipe(result => (result._tag === 'Success' ? result.success : ''))
                .split('\u0000')
              user = user_
              yield* say('235 2.7.0 authenticated')
            } else if (verb === 'MAIL' && refuse.mail !== undefined) {
              attempts.count += 1
              yield* say(refuse.mail)
            } else if (verb === 'MAIL') {
              from = line.replace(/^MAIL FROM:<([^>]*)>.*$/i, '$1')
              to = []
              attempts.count += 1
              yield* say('250 2.1.0 ok')
            } else if (verb === 'RCPT' && refuse.rcpt !== undefined) yield* say(refuse.rcpt)
            else if (verb === 'RCPT') {
              to = [...to, line.replace(/^RCPT TO:<([^>]*)>.*$/i, '$1')]
              yield* say('250 2.1.5 ok')
            } else if (verb === 'DATA') {
              inData = true
              yield* say('354 end with <CRLF>.<CRLF>')
            } else if (verb === 'QUIT') {
              yield* say('221 2.0.0 bye')
              return
            } else yield* say('502 5.5.2 not implemented')
          }
        }
      }),
    ).pipe(Effect.ignore)

  yield* Effect.forkScoped(server.run(session))
  const address = server.address
  if (address._tag === 'UnixPathAddress') return yield* Effect.die(new Error('the fake relay did not bind a TCP port'))

  return { port: address.port, next: Queue.take(arrivals), received, refuse, attempts }
})
