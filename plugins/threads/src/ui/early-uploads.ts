import { Intent, type KernelClient } from '@notrecode/web-plugin/client'
import { attachmentReads } from '@notrecode/web-plugin/attachment-reads'
import { Deferred, Effect, Schema, Semaphore } from 'effect'
import { earlyDrops } from './attachments.ts'

/**
 * A picked, dropped or pasted file's bytes, sent while the message is still being written, as Slack, Gmail and ChatGPT do:
 * "Sending…" then waits for one small `artifacts.put { upload }` and not for the file. The server only holds the bytes in
 * memory (`artifacts.putPart`), so a file taken out of the draft was never stored: the page says so and they go at once,
 * and a page that closes without a word leaves them two minutes. Whatever goes wrong here is silent, because the send then
 * brings the file itself, as it does with `artifacts.uploadEarly` off.
 */

/**
 * The most of one file a request carries, in bytes; a larger file goes in parts. One long frame holds back the pings
 * behind it, and a ping unanswered for 10 s drops the connection: at this size an uplink of about 1.5 Mbit/s keeps up.
 */
export const partBytes = 1024 * 1024
/** The same in base64 characters. Whole groups of four, so each part decodes on its own. */
export const partChars = Math.floor(partBytes / 3) * 4

/** What the page has on the wire at once, over every send and every early upload together: one part's worth. */
export const wire = Semaphore.makeUnsafe(partBytes)

/** How much of the wire a request with this many base64 characters takes. */
export const wireBytes = (chars: number) => Math.max(1, Math.min(partBytes, Math.ceil((chars * 3) / 4)))

/** Sends a file's bytes in parts, one after another, and answers how many the server holds for `artifacts.put { upload }`. */
export const sendParts = Effect.fn('attachment parts send')(function* (
  client: KernelClient['Service'],
  input: { readonly upload: string; readonly base64: string; readonly options?: { readonly correlationId: string } | undefined },
) {
  let held = 0
  for (let from = 0; from < input.base64.length; from += partChars) {
    const base64 = input.base64.slice(from, from + partChars)
    const part = { upload: input.upload, offset: (from / 4) * 3, base64 }
    held = (yield* wire.withPermits(wireBytes(base64.length))(attachmentReads.of().putPart(client, part, input.options))).received
  }

  return held
})

/** Larger files wait for the send: the server holds every early file in memory, and most pictures are far smaller. */
export const earlyBytes = 10 * 1024 * 1024
/** Under the server's two minutes, so the file of a message that takes long to write stays held. */
const renewEvery = '1 minute'
/** After this many minutes the draft was left alone: the server forgets the file, and the send brings it. */
const renewals = 15

const Setting = Schema.Struct({ settings: Schema.Array(Schema.Struct({ value: Schema.Json })) })

/** `artifacts.uploadEarly`, read per file so a change applies to the next one; on when the server does not say. */
const allowed = (client: KernelClient['Service']) =>
  client.invokeById('config.get', { key: 'artifacts.uploadEarly' }, { readOnly: true }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Setting)),
    Effect.map(({ settings }) => settings[0]?.value !== false),
    Effect.timeout('3 seconds'),
    Effect.catch(() => Effect.succeed(true)),
  )

interface Held {
  /** Whether the server holds the whole file; answered once, when its last part was taken or the upload gave up. */
  readonly sent: Deferred.Deferred<boolean>
  /** Ends the upload: `true` when a send takes the file, `false` when it left the draft. */
  readonly ended: Deferred.Deferred<boolean>
}

const held = new Map<string, Held>()

/** Starts sending a file the composer just read, in the background, and answers the upload its send can name. */
const start = Effect.fnUntraced(function* (client: KernelClient['Service'], file: { readonly size: number; readonly dataUrl: string }) {
  const base64 = file.dataUrl.slice(file.dataUrl.indexOf(',') + 1)
  if (base64 === '' || file.size > earlyBytes) return undefined
  const upload = Intent.fresh()
  const entry: Held = { sent: Deferred.makeUnsafe(), ended: Deferred.makeUnsafe() }
  held.set(upload, entry)
  earlyDrops.set(upload, () => Deferred.doneUnsafe(entry.ended, Effect.succeed(false)))
  let asked = false
  const send = Effect.gen(function* () {
    if (!(yield* allowed(client))) return false
    asked = true
    const bytes = yield* sendParts(client, { upload, base64 })
    yield* Deferred.succeed(entry.sent, true)
    for (let renewal = 0; renewal < renewals; renewal++) {
      yield* Effect.sleep(renewEvery)
      const kept = yield* attachmentReads.of().putPart(client, { upload, offset: bytes, base64: '' })
      if (kept.received !== bytes) return false
    }

    return false
  })
  yield* send.pipe(
    Effect.catch(() => Effect.succeed(false)),
    Effect.raceFirst(Deferred.await(entry.ended)),
    Effect.tap(taken => {
      held.delete(upload)
      earlyDrops.delete(upload)
      return Deferred.succeed(entry.sent, false).pipe(
        // An empty part at byte 0: the server lets go of what it holds.
        Effect.andThen(taken || !asked ? Effect.void : Effect.ignore(attachmentReads.of().putPart(client, { upload, offset: 0, base64: '' }))),
      )
    }),
    Effect.forkDetach,
  )

  return upload
})

/** Takes a file for its send, waiting for the bytes still on their way: true when the server holds all of them. */
const take = Effect.fnUntraced(function* (upload: string | undefined) {
  const entry = upload === undefined ? undefined : held.get(upload)
  if (entry === undefined) return false
  const whole = yield* Deferred.await(entry.sent)
  yield* Deferred.succeed(entry.ended, whole)

  return whole
})

export const EarlyUploads = { start, take }
