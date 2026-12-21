import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { messagesWatch, type MessagesEvent, ThreadNotFound, ThreadsStorageFailure } from '@notrecode/threads/contracts'
import { type InvokeError } from '@notrecode/kernel/errors'
import { Context, Effect, FileSystem, Layer, Path, Queue, Schema, type Cause, type Scope, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { HttpClient, HttpClientRequest } from 'effect/http'
import type { FederatedParticipant, SignedCapability } from '../src/contracts.ts'
import { type Installation, startInstallation } from '../src/node.ts'
import { type RequestPayload, RequestWire } from '../src/wire.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

export { startInstallation, type Installation } from '../src/node.ts'

const temporaryDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.makeTempDirectoryScoped({ prefix: 'notre-federation-' })
})

const startNamed = (path: Path.Path, directory: string, name: string) => startInstallation({ databasePath: path.join(directory, `${name}.sqlite`) })

/** Two independent installations, each with its own sqlite file, key, port and kernel. */
export const startPair = Effect.gen(function* () {
  const path = yield* Path.Path
  const directory = yield* temporaryDirectory
  const a = yield* startNamed(path, directory, 'a')
  const b = yield* startNamed(path, directory, 'b')

  return { directory, a, b, pathOf: (name: string) => path.join(directory, `${name}.sqlite`) }
})

/** Three independent installations, used for hosting moves from A to C. */
export const startTrio = Effect.gen(function* () {
  const path = yield* Path.Path
  const directory = yield* temporaryDirectory
  const a = yield* startNamed(path, directory, 'a')
  const b = yield* startNamed(path, directory, 'b')
  const c = yield* startNamed(path, directory, 'c')

  return { directory, a, b, c, pathOf: (name: string) => path.join(directory, `${name}.sqlite`) }
})

export const invocationOf = (participant: Invocation['participant'], name = 'corr'): Invocation => ({
  participant,
  scope: {},
  correlationId: `${name}-${participant.id.slice(-6)}`,
})

export const as = (participant: Invocation['participant'], name = 'corr') => withInvocation(invocationOf(participant, name))

export const text = (value: string) => ({ _tag: 'Text' as const, text: value })

const seqsOf = (event: MessagesEvent): Array<number> => (event._tag === 'Snapshot' ? event.messages.map(message => message.seq) : [event.message.seq])

const textsOf = (event: MessagesEvent): Array<string> =>
  (event._tag === 'Snapshot' ? event.messages : [event.message]).flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))

export interface MessageWatch {
  readonly take: Effect.Effect<MessagesEvent, ThreadNotFound | ThreadsStorageFailure | InvokeError | Cause.Done>
  /** Seq numbers of every message the watch delivered, in delivery order, until `count` were seen. */
  readonly seqsUntil: (count: number) => Effect.Effect<Array<number>, ThreadNotFound | ThreadsStorageFailure | InvokeError | Cause.Done>
  /** Text of every message the watch delivered, in delivery order, until `count` were seen. */
  readonly textsUntil: (count: number) => Effect.Effect<Array<string>, ThreadNotFound | ThreadsStorageFailure | InvokeError | Cause.Done>
  /** Seq and text of every message the watch delivered, in delivery order, until `count` were seen. */
  readonly messagesUntil: (
    count: number,
  ) => Effect.Effect<Array<{ readonly seq: number; readonly text: string }>, ThreadNotFound | ThreadsStorageFailure | InvokeError | Cause.Done>
}

/**
 * Opens a live `messages.watch` through a participant and returns a queue of events. The fiber starts now, so a test can
 * send and move a thread after subscribing; the kernel reads `CurrentInvocation` when the stream starts, hence the
 * service on the whole stream, not just the effect that builds it.
 */
export const watchMessages = (
  installation: Installation,
  resource: string,
  invocation: Invocation,
  cursor?: number,
): Effect.Effect<MessageWatch, never, Scope.Scope> =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<MessagesEvent, ThreadNotFound | ThreadsStorageFailure | InvokeError | Cause.Done>()
    yield* installation.kernel.stream(messagesWatch, { thread: resource, ...(cursor === undefined ? {} : { cursor }) }).pipe(
      Stream.provideService(CurrentInvocation, invocation),
      Stream.runForEach(event => Queue.offer(queue, event)),
      // A stream failure must reach the queue, or a test would hang instead of reporting the error.
      Effect.catch(error => Queue.fail(queue, error)),
      Effect.forkScoped,
    )

    const seqsUntil = (count: number) =>
      Effect.gen(function* () {
        const seqs: Array<number> = []
        while (seqs.length < count) {
          const event = yield* Queue.take(queue)
          seqs.push(...seqsOf(event))
        }

        return seqs
      })
    const textsUntil = (count: number) =>
      Effect.gen(function* () {
        const values: Array<string> = []
        while (values.length < count) {
          const event = yield* Queue.take(queue)
          values.push(...textsOf(event))
        }

        return values
      })
    const messagesUntil = (count: number) =>
      Effect.gen(function* () {
        const delivered: Array<{ readonly seq: number; readonly text: string }> = []
        while (delivered.length < count) {
          const event = yield* Queue.take(queue)
          const messages = event._tag === 'Snapshot' ? event.messages : [event.message]
          for (const message of messages)
            delivered.push({ seq: message.seq, text: message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('') })
        }

        return delivered
      })
    return { take: Queue.take(queue), seqsUntil, textsUntil, messagesUntil }
  })

/** Invitations travel out of band, so the schema round-trip is part of the contract. */
export const overTheWire = <A, I>(schema: Schema.Codec<A, I>, value: A): A => Schema.decodeUnknownSync(schema)(Schema.encodeSync(schema)(value))

/** Reads the messages table of one installation's file through a second connection, proving the files never merge. */
export const messageRows = (filename: string) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(SqlitePlatform.node({ filename }))
    const sql = Context.get(context, SqlClient.SqlClient)
    return yield* sql`SELECT thread_id, seq FROM messages ORDER BY thread_id, seq`
  }).pipe(Effect.scoped)

export const messageCounts = (filename: string) => Effect.map(messageRows(filename), rows => rows.length)

/** Moves a thread's archive back `days`, so the cold move takes it without waiting a month of wall clock. */
export const backdateArchive = (options: { readonly filename: string; readonly thread: string; readonly days: number }) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(SqlitePlatform.node({ filename: options.filename }))
    const sql = Context.get(context, SqlClient.SqlClient)
    yield* sql`UPDATE threads SET archived_at = archived_at - ${options.days * 86_400_000} WHERE id = ${options.thread}`
  }).pipe(Effect.scoped)

const participantRef = (participant: Invocation['participant']): FederatedParticipant => {
  const base: FederatedParticipant = {
    id: participant.id,
    kind: participant.kind,
    ...(participant.installation === undefined ? {} : { installation: participant.installation }),
  }
  return participant.onBehalfOf === undefined ? base : { ...base, onBehalfOf: participantRef(participant.onBehalfOf) }
}

export interface RawRequestOptions {
  readonly operation: string
  /** The operation input in its JSON codec form, as the wire carries it. */
  readonly input: Schema.Json
  readonly participant: Invocation['participant']
  readonly capability: SignedCapability
  readonly audience: string
  readonly nonce?: string | undefined
  readonly issuedAt?: number | undefined
  readonly correlationId?: string | undefined
}

export const requestPayload = (options: RawRequestOptions): RequestPayload => ({
  operation: options.operation,
  input: options.input,
  participant: participantRef(options.participant),
  capability: options.capability,
  audience: options.audience,
  correlationId: options.correlationId ?? 'raw-correlation',
  nonce: options.nonce ?? WallClock.randomId(),
  // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- sync helper (protocol.test.ts calls it outside an Effect); the live server checks freshness against real time
  issuedAt: options.issuedAt ?? WallClock.currentTimeMillis(),
})

export interface SignedCall {
  readonly status: number
  readonly json: unknown
}

/** Posts one request body to a federation route and reads the answer; used with a hand-built or tampered envelope too. */
export const postEnvelope = (options: {
  readonly url: string
  readonly path: string
  readonly body: unknown
}): Effect.Effect<SignedCall, never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const response = yield* client.execute(HttpClientRequest.post(`${options.url}${options.path}`).pipe(HttpClientRequest.bodyJsonUnsafe(options.body)))

    return { status: response.status, json: yield* response.json }
  }).pipe(Effect.orDie)

/** Posts a signed request envelope to a federation route, as a peer's protocol client would. */
export const postSigned = (options: {
  readonly url: string
  readonly path: string
  readonly payload: RequestPayload
  readonly signer: { sign: (payload: Schema.Json) => Effect.Effect<string> }
}): Effect.Effect<SignedCall, never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const payload = RequestWire.encode(options.payload)
    const signature = yield* options.signer.sign(payload)
    return yield* postEnvelope({ url: options.url, path: options.path, body: { payload, signature } })
  })
