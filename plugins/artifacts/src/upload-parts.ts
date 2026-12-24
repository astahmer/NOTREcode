import { Clock, Effect, Result } from 'effect'
import { Base64 } from 'effect/encoding'
import { ArtifactRejected } from './contracts.ts'

/**
 * Files sent in parts (`artifacts.putPart`), held in memory until `artifacts.put { upload }` stores them whole: a browser
 * sends a large file as many small requests, so no single frame holds its connection's pings back or meets the frame limit.
 *
 * An upload belongs to the caller that started it: its key carries their identity, so nobody adds to or stores another
 * caller's bytes, even with the upload's id.
 */

interface HeldUpload {
  readonly parts: Array<Uint8Array>
  received: number
  touchedAt: number
}

/** How long an upload waits for its next part before its bytes are dropped: a closed page never says it gave up. */
const idleMillis = 2 * 60_000

const reject = (reason: ArtifactRejected['reason'], message: string, hint: string) => new ArtifactRejected({ reason, message, hint })

const startOver = 'Send the file again from its first byte, under a new upload id.'

export interface UploadPart {
  readonly owner: string
  readonly upload: string
  readonly offset: number
  readonly base64: string
}

export const makeUploadParts = (options: { readonly maxBytes: number }) => {
  const held = new Map<string, HeldUpload>()
  // Two files of the largest size at once: what clients can make the server hold is bounded whatever they send.
  const maxHeldBytes = 2 * options.maxBytes
  const keyOf = (input: { readonly owner: string; readonly upload: string }) => JSON.stringify([input.owner, input.upload])

  const dropIdle = (now: number) => {
    for (const [key, upload] of held) if (now - upload.touchedAt > idleMillis) held.delete(key)
  }

  const heldBytes = () => {
    let total = 0
    for (const upload of held.values()) total += upload.received
    return total
  }

  /**
   * Adds one part. Parts come in order; the last one sent again (its answer was lost with the connection) changes nothing.
   * An empty part is a word about the upload: at the byte it has reached, keep it waiting; at byte 0, drop it.
   */
  const append = Effect.fnUntraced(function* (input: UploadPart) {
    const now = yield* Clock.currentTimeMillis
    dropIdle(now)
    const decoded = Base64.decode(input.base64)
    if (Result.isFailure(decoded)) return yield* reject('invalid-source', 'base64 is not valid', 'Send standard base64 of the bytes of this part.')
    const bytes = decoded.success
    const key = keyOf(input)
    const known = held.get(key)
    const received = known?.received ?? 0
    if (bytes.length === 0) {
      if (input.offset === 0) held.delete(key)
      else if (known !== undefined && input.offset === received) known.touchedAt = now
      return input.offset === 0 ? 0 : received
    }
    const last = known?.parts.at(-1)
    if (known !== undefined && last !== undefined && input.offset === received - last.length && bytes.length === last.length) {
      known.touchedAt = now
      return received
    }
    if (input.offset !== received)
      return yield* reject('invalid-source', `the part starts at byte ${input.offset}, but ${received} bytes of this upload are held`, startOver)
    if (received + bytes.length > options.maxBytes) {
      held.delete(key)
      return yield* reject(
        'too-large',
        `the file is over the ${options.maxBytes}-byte limit`,
        'Attach a smaller file, or raise plugins.builtin.artifacts.config.maxBytes.',
      )
    }
    if (heldBytes() + bytes.length > maxHeldBytes) {
      held.delete(key)
      return yield* reject('store-full', 'too many large files are being uploaded at once', 'Wait for the other uploads to finish, then send the file again.')
    }
    const upload = known ?? { parts: [], received: 0, touchedAt: now }
    upload.parts.push(bytes)
    upload.received += bytes.length
    upload.touchedAt = now
    held.set(key, upload)

    return upload.received
  })

  /** The whole file an upload's parts make, which are then forgotten. */
  const take = Effect.fnUntraced(function* (input: { readonly owner: string; readonly upload: string }) {
    const key = keyOf(input)
    const upload = held.get(key)
    if (upload === undefined)
      return yield* reject('invalid-source', 'no bytes are held for this upload: it waited too long, or the server restarted', startOver)
    held.delete(key)
    const bytes = new Uint8Array(upload.received)
    let offset = 0
    for (const part of upload.parts) {
      bytes.set(part, offset)
      offset += part.length
    }

    return bytes
  })

  /** Frees what abandoned uploads hold, for as long as the plugin runs. */
  const sweep = Clock.currentTimeMillis.pipe(Effect.map(dropIdle), Effect.delay(idleMillis), Effect.forever)

  return { append, take, sweep }
}
