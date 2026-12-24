import { CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { type KernelHandleShape } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { notificationsTerminal } from '@notrecode/inbox/contracts'
import { scanOsc } from '@notrecode/inbox/osc'
import { ParticipantRef } from '@notrecode/threads/contracts'
import { Cause, Duration, Effect, FileSystem, Option, Path, Schema, Semaphore } from 'effect'
import { logWindow } from './protocol.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * Who a process's terminal notifications go to and how far its log was read for them. The supervisor writes logs and
 * knows nothing of participants, so the plugin keeps this beside them: `<home>/processes/attention.json`.
 */
const Entry = Schema.Struct({
  log: Schema.String,
  /** Byte offset up to which the log was scanned; an unterminated escape at the end is read again next time. */
  cursor: Schema.Int,
  participant: Schema.NullOr(ParticipantRef),
  thread: Schema.NullOr(Schema.String),
  /** Which start of the process this is, and how often its log began again since: with a place in the log, they name one escape. */
  run: Schema.optionalKey(Schema.String),
  restarts: Schema.optionalKey(Schema.Int),
})
type Entry = typeof Entry.Type

const State = Schema.Struct({ entries: Schema.Record(Schema.String, Entry) })
type State = typeof State.Type
const StateJson = Schema.fromJsonString(State)
const decodeState = Schema.decodeUnknownEffect(StateJson)
const encodeState = Schema.encodeEffect(StateJson)

const decoder = new TextDecoder()
const encoder = new TextEncoder()

const humanBehind = (participant: Participant): ParticipantRef | null => {
  const human = participant.kind === 'human' ? participant : participant.onBehalfOf?.kind === 'human' ? participant.onBehalfOf : undefined
  return human === undefined ? null : { id: human.id, kind: human.kind, installation: human.installation ?? null }
}

export interface Attention {
  /** Records the caller of `processes.start` as the recipient, from the log's current end (old output never notifies). */
  readonly track: (input: { readonly name: string; readonly log: string }) => Effect.Effect<void>
  /** Drops a stopped process's entry: nothing can reach it, and the scan would stat its log every pass for the life of the process. */
  readonly forget: (name: string) => Effect.Effect<void>
  /** One pass over every tracked log: new escapes become `notifications.terminal` calls. Returns how many were sent. */
  readonly scan: (handle: KernelHandleShape) => Effect.Effect<number>
}

/** Entries the ledger keeps: the scan stats each one every pass, so a long-lived home must not accumulate them. */
const maxEntries = 256

/** `notifications.terminal`'s input, with its optional keys writable: each is added only when it is present. */
type WritableTerminalCall = { -readonly [Key in keyof typeof notificationsTerminal.input.Type]: (typeof notificationsTerminal.input.Type)[Key] }

const bounded = (entries: Record<string, Entry>): Record<string, Entry> => {
  const names = Object.keys(entries)
  if (names.length <= maxEntries) return entries
  return Object.fromEntries(names.slice(names.length - maxEntries).map(name => [name, entries[name]!]))
}

export const makeAttention = Effect.fn('attention make')(function* (options: { readonly home: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(options.home, 'processes', 'attention.json')
  const lock = yield* Semaphore.make(1)

  const read: Effect.Effect<State> = fs.readFileString(file).pipe(
    Effect.flatMap(decodeState),
    Effect.orElseSucceed((): State => ({ entries: {} })),
  )
  const write = (state: State) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(file), { recursive: true })
      const temporary = `${file}.${WallClock.randomId()}.tmp`
      yield* fs.writeFileString(temporary, yield* encodeState(state))
      yield* fs.rename(temporary, file)
    }).pipe(Effect.catchCause(cause => Effect.logWarning('processes: could not save the notification cursor; a notification may repeat', { cause })))

  const sizeOf = (log: string) =>
    fs.stat(log).pipe(
      Effect.map(info => Number(info.size)),
      Effect.orElseSucceed(() => 0),
    )

  /** The log's size, or `none` when the log is gone: a process whose log was removed can never notify again. */
  const sizeOrGone = (log: string) =>
    fs.stat(log).pipe(
      Effect.map(info => Option.some(Number(info.size))),
      Effect.catchIf(
        error => error.reason._tag === 'NotFound',
        () => Effect.succeed(Option.none<number>()),
      ),
      Effect.orElseSucceed(() => Option.some(0)),
    )

  const track: Attention['track'] = input =>
    lock.withPermit(
      Effect.gen(function* () {
        const invocation = yield* Effect.serviceOption(CurrentInvocation)
        const participant = Option.getOrNull(Option.map(invocation, value => humanBehind(value.participant)))
        const thread = Option.getOrNull(Option.map(invocation, value => value.scope.thread ?? null))
        const state = yield* read
        const cursor = yield* sizeOf(input.log)
        yield* write({
          entries: bounded({ ...state.entries, [input.name]: { log: input.log, cursor, participant, thread, run: WallClock.randomId(), restarts: 0 } }),
        })
      }),
    )

  const forget: Attention['forget'] = name =>
    lock.withPermit(
      Effect.gen(function* () {
        const state = yield* read
        if (!(name in state.entries)) return
        const entries = { ...state.entries }
        delete entries[name]
        yield* write({ entries })
      }),
    )

  const readFrom = (log: string, from: number, size: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fs.open(log)
        const chunk = yield* handle.readAlloc(Math.min(size - from, logWindow.maxTailBytes), { position: BigInt(from) })

        return Option.getOrElse(chunk, () => new Uint8Array())
      }),
    ).pipe(Effect.orElseSucceed(() => new Uint8Array()))

  const scan: Attention['scan'] = handle =>
    lock
      .withPermit(
        Effect.gen(function* () {
          const state = yield* read
          let sent = 0
          let changed = false
          const entries = { ...state.entries }
          for (const [name, entry] of Object.entries(state.entries)) {
            const size = yield* sizeOrGone(entry.log)
            if (Option.isNone(size)) {
              // Its log is gone, so it can never notify again: drop it instead of stat-ing it on every pass.
              delete entries[name]
              changed = true
              continue
            }
            if (size.value === entry.cursor) continue
            // The log was replaced: start over at its beginning.
            const replaced = size.value < entry.cursor
            const from = replaced ? 0 : entry.cursor
            const restarts = (entry.restarts ?? 0) + (replaced ? 1 : 0)
            const bytes = yield* readFrom(entry.log, from, size.value)
            // A cut may split a character: leave its remainder for the next pass.
            const text = decoder.decode(bytes).replace(/\uFFFD+$/u, '')
            const result = scanOsc(text)
            const consumed = encoder.encode(text.slice(0, text.length - result.pending.length)).length
            entries[name] = { ...entry, cursor: from + consumed, restarts }
            changed = true
            if (result.notifications.length === 0 || entry.participant === null) continue
            // Another server or plugin generation may read the same bytes before either saves its cursor, so each escape
            // carries the place it ended at: the inbox records one place once.
            const [first, ...rest] = result.notifications.map((found, index) => ({
              title: found.title,
              body: found.body,
              key: `${entry.run ?? ''}:${restarts}:${from + encoder.encode(text.slice(0, result.ends[index])).length}`,
            }))
            if (first === undefined) continue
            const kernel = yield* handle.ready
            // Without the inbox there is nowhere to record it; the escape is still stripped from displayed output.
            if (Option.isNone(yield* Effect.option(kernel.operation(notificationsTerminal.id)))) continue
            const call: WritableTerminalCall = {
              source: { kind: 'process', id: name },
              participant: entry.participant,
              notifications: [first, ...rest],
            }
            if (entry.thread !== null) call.thread = entry.thread
            yield* kernel.invoke(notificationsTerminal, call).pipe(
              Effect.tap(recorded =>
                Effect.sync(() => {
                  sent += recorded.items.length
                }),
              ),
              Effect.catchCause(cause => Effect.logWarning(`processes: the notification from ${name} could not be recorded`, { cause: Cause.pretty(cause) })),
            )
          }
          if (changed) yield* write({ entries })

          return sent
        }),
      )
      .pipe(Effect.withSpan('processes attention scan'))

  const attention: Attention = { track, forget, scan }
  return attention
})

/** The background pass: sleeps first, so a boot never reads a log. */
export const pollAttention = (input: { readonly attention: Attention; readonly handle: KernelHandleShape; readonly every: number }) =>
  input.attention.scan(input.handle).pipe(repeatWhileCurrent(input.handle, Duration.millis(input.every), { waitFirst: true }))
