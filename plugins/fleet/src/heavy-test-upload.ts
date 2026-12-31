import { ByteSize, Clock, Context, Duration, Effect, Fiber, FileSystem, Layer, Path, Schema, Scope, Semaphore } from 'effect'
import { Digest, SecureRandom } from 'effect/crypto'

/**
 * Staging for a paired heavy test upload, before anything is validated or materialized: the bytes arrive in chunks over
 * several calls, so they live in one owner-only file per receipt under a staging root this generation owns. Nothing here
 * is a wire contract: a caller is the host, which passes the owner it verified, never an owner an uploader names.
 *
 * The scope is one hosted generation, not a job queue. An interrupted upload is retried by an explicit resubmission:
 * nothing in this module remembers a receipt across a restart, and nothing dispatches a test when a reconnection arrives.
 */

/** How many bytes one upload may advertise, before its first chunk. */
export const maxUploadBytes = 128 * 1024 * 1024
/** How many bytes every active upload reserves together: a second 128 MiB upload waits for the first to claim or go. */
export const maxTotalBytes = 256 * 1024 * 1024
/** How many uploads one generation stages at once. */
export const maxActiveUploads = 4
/** The most bytes one `append` carries: a chunk is a wire unit, not a file. */
export const maxChunkBytes = 256 * 1024
/** How long a receipt lives from `begin`, whatever progress it makes: a stalled uploader's reservation is reclaimed. */
export const uploadExpiryMs = 15 * 60 * 1_000

/** A receipt is 16 random bytes in hex, so it names a file in the staging root and nothing else. */
const receiptPattern = /^[0-9a-f]{32}$/u
/** The advertised digest, as `Digest.sha256` prints it. */
const sha256Pattern = /^[0-9a-f]{64}$/u
const fileSuffix = '.upload'

const toHex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')

/** A size as a refusal reads it: whole bytes, whole KiB, or one decimal of MiB. */
const sizeLabel = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`

/** The refusals a caller can act on, each naming the one thing to change. */
const refusalReasons = ['size', 'sha256', 'bytes', 'active', 'chunk', 'offset', 'incomplete', 'digest', 'staging'] as const
type UploadRefusal = (typeof refusalReasons)[number]

// audit-justified error-hint: `message` names the value and the cap it crossed, `hint` the call to make next
class TestUploadRefused extends Schema.TaggedError<TestUploadRefused>()('TestUploadRefused', {
  receipt: Schema.String,
  reason: Schema.Literals(refusalReasons),
  message: Schema.String,
  /** The one next step in the caller's words: which field to change, or that this upload is finished. */
  hint: Schema.String,
}) {}

/**
 * One answer for every receipt this owner cannot use: never begun, another owner's, expired, already claimed. Keeping
 * them identical is the point — a caller learns nothing about which receipts exist beyond the ones it holds.
 */
// audit-justified error-hint: `message` is deliberately one sentence for four causes, `hint` the retry
class TestUploadUnavailable extends Schema.TaggedError<TestUploadUnavailable>()('TestUploadUnavailable', {
  receipt: Schema.String,
  message: Schema.String,
  /** Resubmit the upload with a new receipt: this one is gone, and it is not this owner's to inspect. */
  hint: Schema.String,
}) {}

/** What a caller begins: the bytes it is about to send, described before any of them arrives. */
interface BeginUpload {
  /** The owner the host verified. Wire input never supplies this. */
  readonly owner: string
  /** Exactly how many bytes the upload will hold; a claim refuses a receipt that never reached it. */
  readonly size: number
  /** The sha256 of those bytes, lowercase hex: a claim refuses staged bytes that do not hash to it. */
  readonly sha256: string
}

/** Where one upload stands: the offset the caller must continue from, and when the receipt stops working. */
interface UploadReceipt {
  readonly receipt: string
  readonly owner: string
  readonly size: number
  readonly sha256: string
  readonly offset: number
  /** An absolute instant in epoch milliseconds, measured from `begin`, never extended by an append. */
  readonly expiresAt: number
}

/** One chunk, at the exact offset the previous append reported. */
interface AppendUpload {
  readonly owner: string
  readonly receipt: string
  readonly offset: number
  readonly chunk: Uint8Array
}

/** A receipt as the host holds it: the owner binding always comes from verified context, never from the wire. */
interface UploadHandle {
  readonly owner: string
  readonly receipt: string
}

export interface HeavyTestUploadsShape {
  /** Reserves the advertised size and digest, and creates the empty staging file. */
  readonly begin: (input: BeginUpload) => Effect.Effect<UploadReceipt, TestUploadRefused>
  /** Writes one chunk at the exact next offset; a gap, an overlap or an oversize chunk is refused. */
  readonly append: (input: AppendUpload) => Effect.Effect<UploadReceipt, TestUploadRefused | TestUploadUnavailable>
  /** Checks the full size and the digest, then hands the bytes back and consumes the receipt in one step. */
  readonly claim: (input: UploadHandle) => Effect.Effect<Uint8Array, TestUploadRefused | TestUploadUnavailable>
  /** Drops one unclaimed upload of this owner: its file, its reservation and its expiry. */
  readonly discard: (input: UploadHandle) => Effect.Effect<void, TestUploadUnavailable>
}

export interface HeavyTestUploadOptions {
  /** The staging root this generation owns: made 0700 on first use, never a path an uploader names. */
  readonly root: string
  /** Defaults to {@link maxUploadBytes}. */
  readonly maxUploadBytes?: number | undefined
  /** Defaults to {@link maxTotalBytes}. */
  readonly maxTotalBytes?: number | undefined
  /** Defaults to {@link maxActiveUploads}. */
  readonly maxActiveUploads?: number | undefined
  /** Defaults to {@link maxChunkBytes}. */
  readonly maxChunkBytes?: number | undefined
  /** Defaults to {@link uploadExpiryMs}. */
  readonly expiryMs?: number | undefined
}

/** The staged uploads one hosted generation holds; released with every file it still owns. */
export class HeavyTestUploads extends Context.Service<HeavyTestUploads, HeavyTestUploadsShape>()('notrecode/fleet/HeavyTestUploads') {}

interface Held {
  readonly receipt: string
  readonly owner: string
  readonly size: number
  readonly sha256: string
  readonly file: string
  readonly expiresAt: number
  offset: number
  /** The scoped fiber that reclaims this receipt at its expiry; interrupted when a claim or a discard consumes it. */
  expiry: Fiber.Fiber<void, never> | undefined
}

const unavailable = (receipt: string) =>
  new TestUploadUnavailable({
    receipt,
    message: `test upload ${receipt} is not available to this owner`,
    hint: 'Resubmit the upload: a receipt is usable only by the owner that began it, before its fifteen-minute expiry, and once.',
  })

const refused = (receipt: string, reason: UploadRefusal, message: string, hint: string) => new TestUploadRefused({ receipt, reason, message, hint })

/**
 * The staging store of one hosted generation. Every transition runs under one lock, so two appends cannot write the same
 * offset and two claims cannot both return the same bytes; a receipt is either in the map, being consumed, or gone.
 */
const makeHeavyTestUploads = Effect.fn('fleet heavy test uploads')(function* (options: HeavyTestUploadOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const digest = yield* Digest.Digest
  const random = yield* SecureRandom.SecureRandom
  const scope = yield* Scope.Scope
  const lock = yield* Semaphore.make(1)
  const limits = {
    maxUploadBytes: options.maxUploadBytes ?? maxUploadBytes,
    maxTotalBytes: options.maxTotalBytes ?? maxTotalBytes,
    maxActiveUploads: options.maxActiveUploads ?? maxActiveUploads,
    maxChunkBytes: options.maxChunkBytes ?? maxChunkBytes,
    expiryMs: options.expiryMs ?? uploadExpiryMs,
  }
  const held = new Map<string, Held>()
  let reserved = 0

  /** Serializes state transitions: one receipt is appended to, claimed or dropped by one caller at a time. */
  const exclusive = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => lock.withPermits(1)(effect)

  const viewOf = (entry: Held): UploadReceipt => ({
    receipt: entry.receipt,
    owner: entry.owner,
    size: entry.size,
    sha256: entry.sha256,
    offset: entry.offset,
    expiresAt: entry.expiresAt,
  })

  /** Removes one staged file. A file that is already gone is done; one the disk refuses is a warning, not a refusal. */
  const dropFile = (entry: Held) =>
    fs
      .remove(entry.file)
      .pipe(
        Effect.catch(error =>
          error.reason._tag === 'NotFound'
            ? Effect.void
            : Effect.logWarning(`fleet: a staged test upload could not be removed (${error.reason._tag}); it serves no claim`),
        ),
      )

  /** Takes a receipt out of the accounting, so its bytes and its slot are free for the next upload. */
  const forget = (entry: Held) =>
    Effect.sync(() => {
      if (held.get(entry.receipt) !== entry) return
      held.delete(entry.receipt)
      reserved -= entry.size
    })

  /** Reclaims a receipt at its expiry: the accounting first, then the file, so no claim can race the removal. */
  const expire = (entry: Held) =>
    Effect.gen(function* () {
      yield* forget(entry)
      yield* dropFile(entry)
    })

  /** Ends a receipt a caller consumed: stops its expiry fiber, frees its reservation and removes its file. */
  const end = (entry: Held) =>
    Effect.gen(function* () {
      const expiry = entry.expiry
      entry.expiry = undefined
      yield* forget(entry)
      if (expiry !== undefined) yield* Fiber.interrupt(expiry)
      yield* dropFile(entry)
    })

  /** The receipt this owner may still use, or the one answer every unusable receipt gets. */
  const usable = (owner: string, receipt: string) =>
    Effect.gen(function* () {
      if (!receiptPattern.test(receipt)) return yield* unavailable(receipt)
      const entry = held.get(receipt)
      if (entry === undefined || entry.owner !== owner) return yield* unavailable(receipt)
      if ((yield* Clock.currentTimeMillis) > entry.expiresAt) {
        yield* expire(entry)
        return yield* unavailable(receipt)
      }

      return entry
    })

  /** The staging root, owner-only: created on first use, and corrected if an earlier generation left it looser. */
  const ensureRoot = Effect.andThen(fs.makeDirectory(options.root, { recursive: true, mode: 0o700 }), fs.chmod(options.root, 0o700))

  const stagingHint = (reason: string) =>
    reason === 'NotFound'
      ? 'The staging root disappeared under this generation; restart the coordinator, then resubmit the upload.'
      : 'Check that the fleet staging folder is writable and has room, then resubmit the upload.'

  const begin = (input: BeginUpload) =>
    exclusive(
      Effect.gen(function* () {
        const receipt = toHex(yield* random.randomBytes(16))
        if (!sha256Pattern.test(input.sha256))
          return yield* refused(
            receipt,
            'sha256',
            'the advertised sha256 is not 64 lowercase hex digits',
            'Send the sha256 of the whole file as lowercase hex; that is what a claim checks the staged bytes against.',
          )
        if (!Number.isInteger(input.size) || input.size < 0 || input.size > limits.maxUploadBytes)
          return yield* refused(
            receipt,
            'size',
            `the upload advertises ${input.size} bytes, over the ${sizeLabel(limits.maxUploadBytes)} one upload may hold`,
            'Split the run: one upload per test file, or run the big one locally with `placement: "local"`.',
          )
        if (held.size >= limits.maxActiveUploads)
          return yield* refused(
            receipt,
            'active',
            `${limits.maxActiveUploads} uploads are already staged on this coordinator`,
            'Wait for one of them to claim or expire, then resubmit; nothing here queues a fifth upload.',
          )
        if (reserved + input.size > limits.maxTotalBytes)
          return yield* refused(
            receipt,
            'bytes',
            `this upload would take the staged total to ${sizeLabel(reserved + input.size)}, over the ${sizeLabel(limits.maxTotalBytes)} the active uploads may reserve`,
            'Wait for a staged upload to claim, discard or expire, then resubmit this one.',
          )
        const entry: Held = {
          receipt,
          owner: input.owner,
          size: input.size,
          sha256: input.sha256,
          file: path.join(options.root, `${receipt}${fileSuffix}`),
          expiresAt: (yield* Clock.currentTimeMillis) + limits.expiryMs,
          offset: 0,
          expiry: undefined,
        }
        const staged = yield* ensureRoot.pipe(
          Effect.andThen(fs.writeFile(entry.file, new Uint8Array(0), { flag: 'wx', mode: 0o600 })),
          Effect.match({ onFailure: error => error.reason._tag, onSuccess: () => undefined }),
        )
        if (staged !== undefined) return yield* refused(receipt, 'staging', `the staging root refused a new upload (${staged})`, stagingHint(staged))
        held.set(receipt, entry)
        reserved += entry.size
        entry.expiry = yield* Effect.forkIn(Effect.sleep(Duration.millis(limits.expiryMs)).pipe(Effect.andThen(exclusive(expire(entry)))), scope)

        return viewOf(entry)
      }),
    )

  const append = (input: AppendUpload) =>
    exclusive(
      Effect.gen(function* () {
        const entry = yield* usable(input.owner, input.receipt)
        if (input.chunk.byteLength > limits.maxChunkBytes)
          return yield* refused(
            input.receipt,
            'chunk',
            `this chunk carries ${sizeLabel(input.chunk.byteLength)}, over the ${sizeLabel(limits.maxChunkBytes)} one append takes`,
            `Send at most ${limits.maxChunkBytes} bytes per append, and continue from the offset the last one reported.`,
          )
        if (input.offset !== entry.offset)
          return yield* refused(
            input.receipt,
            'offset',
            `this chunk starts at ${input.offset}, but the upload holds ${entry.offset} bytes`,
            `Continue from offset ${entry.offset}: every append reports it, and a gap would leave the bytes unreadable.`,
          )
        if (entry.offset + input.chunk.byteLength > entry.size)
          return yield* refused(
            input.receipt,
            'bytes',
            `this chunk would take the upload to ${entry.offset + input.chunk.byteLength} bytes, over the ${entry.size} it advertised`,
            'Advertise the file size again with a new receipt, or stop at the advertised size and claim.',
          )
        const written = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* fs.open(entry.file, { flag: 'r+', noFollow: true })
            const info = yield* handle.stat
            // The file is this generation's own: a length that disagrees with the receipt is tampering, not a gap.
            yield* Number(ByteSize.toBigInt(info.size)) === entry.offset ? Effect.void : unavailable(input.receipt)
            yield* handle.seek(BigInt(input.offset), 'start')
            yield* handle.writeAll(input.chunk)
          }).pipe(Effect.match({ onFailure: error => ('reason' in error ? error.reason._tag : 'unavailable'), onSuccess: () => undefined })),
        )
        if (written === 'unavailable') return yield* unavailable(input.receipt)
        if (written !== undefined) return yield* refused(input.receipt, 'staging', `the staging file refused this chunk (${written})`, stagingHint(written))

        entry.offset += input.chunk.byteLength
        return viewOf(entry)
      }),
    )

  const claim = (input: UploadHandle) =>
    exclusive(
      Effect.gen(function* () {
        const entry = yield* usable(input.owner, input.receipt)
        if (entry.offset !== entry.size)
          return yield* refused(
            input.receipt,
            'incomplete',
            `the upload holds ${entry.offset} of the ${entry.size} bytes it advertised`,
            `Send the remaining ${entry.size - entry.offset} bytes from offset ${entry.offset}, then claim again.`,
          )
        const read = yield* fs.readFile(entry.file).pipe(Effect.match({ onFailure: error => error.reason._tag, onSuccess: bytes => bytes }))
        if (typeof read === 'string') {
          yield* end(entry)
          return yield* refused(input.receipt, 'staging', `the staged bytes could not be read back (${read})`, stagingHint(read))
        }
        const matches = (yield* digest.digestHex(Digest.sha256, read)) === entry.sha256
        // Claimed or refused, the receipt is consumed: the reservation goes and the bytes leave the disk either way.
        yield* end(entry)
        if (!matches)
          return yield* refused(
            input.receipt,
            'digest',
            'the staged bytes do not hash to the advertised sha256',
            'Send the file again with a new receipt: the wire disagreed with the digest, so these bytes are discarded rather than run.',
          )

        return read
      }),
    )

  const discard = (input: UploadHandle) =>
    exclusive(
      Effect.gen(function* () {
        yield* end(yield* usable(input.owner, input.receipt))
      }),
    )

  // Every file and every reservation goes with the generation: an interrupted upload is resubmitted, never resumed.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      for (const entry of Array.from(held.values())) yield* expire(entry)
      held.clear()
      reserved = 0
      yield* fs.remove(options.root, { recursive: true, force: true }).pipe(Effect.ignore)
    }),
  )

  yield* Effect.annotateCurrentSpan({ maxActiveUploads: limits.maxActiveUploads, maxUploadBytes: limits.maxUploadBytes })

  return { begin, append, claim, discard } satisfies HeavyTestUploadsShape
})

/** One generation of the staging store; its scope releases every file it holds. */
export const heavyTestUploadsLayer = (options: HeavyTestUploadOptions) => Layer.effect(HeavyTestUploads, makeHeavyTestUploads(options))
