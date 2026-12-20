import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit } from 'effect'
import { CoordinatorMessage, WorkerMessage } from '../src/protocol.ts'
import { makeFrameDecoder, makeFrameEncoder } from '../src/wire.ts'

const encodeWorker = makeFrameEncoder(WorkerMessage)
const decodeWorker = makeFrameDecoder(WorkerMessage)
const encodeCoordinator = makeFrameEncoder(CoordinatorMessage)
const decodeCoordinator = makeFrameDecoder(CoordinatorMessage)

/** Random bytes from Web Crypto, which fills at most 64 KiB per call. */
const randomBytes = (length: number) => {
  const bytes = new Uint8Array(length)
  for (let offset = 0; offset < length; offset += 65536) crypto.getRandomValues(bytes.subarray(offset, Math.min(length, offset + 65536)))
  return bytes
}

/** Gzip through the web `CompressionStream`: content a sync must recognize as compressed already. */
const gzip = (bytes: Uint8Array<ArrayBuffer>) =>
  Effect.promise(async () => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()))

const text = (value: string) => new TextEncoder().encode(value)
const source = text('export const answer = 42\n'.repeat(2000))

describe('fleet frame encoding', () => {
  it.effect('a Changed frame round-trips every content shape: text, compressed, a Node Buffer, empty, and a deletion', () =>
    Effect.gen(function* () {
      const gzipped = yield* gzip(randomBytes(64 * 1024))
      const message: WorkerMessage = {
        _tag: 'Changed',
        requestId: 'r1',
        truncated: false,
        files: [
          { path: 'src/a.ts', content: source },
          { path: 'dist/a.js.gz', content: gzipped },
          // What a file read returns: its `toJSON` must not turn it into an array of numbers.
          { path: 'buffer.bin', content: Buffer.from(randomBytes(1024)) },
          { path: 'empty.txt', content: new Uint8Array(0) },
          { path: 'gone.txt', content: null },
        ],
      }
      const frame = yield* encodeWorker(message)
      assert.instanceOf(frame, Uint8Array, 'a frame carrying content is binary')
      if (typeof frame === 'string') return
      assert.isBelow(frame.byteLength, gzipped.byteLength + source.byteLength / 4, 'the source was deflated and the gzip sent as it is')
      const decoded = yield* decodeWorker(frame)
      assert.isTrue(Exit.isSuccess(decoded))
      if (Exit.isFailure(decoded) || decoded.value._tag !== 'Changed') return
      assert.deepStrictEqual(
        decoded.value.files.map(file => [file.path, file.content === null ? null : [...file.content]]),
        message.files.map(file => [file.path, file.content === null ? null : [...file.content]]),
      )
    }),
  )

  it.effect('a StageChunk round-trips, and a frame without content stays JSON text', () =>
    Effect.gen(function* () {
      const chunk: CoordinatorMessage = {
        _tag: 'StageChunk',
        requestId: 'r2',
        workspaceId: 'w',
        epoch: 1,
        index: 0,
        files: [{ path: 'a.ts', hash: 'h', content: source }],
      }
      const decoded = yield* decodeCoordinator(yield* encodeCoordinator(chunk))
      assert.isTrue(Exit.isSuccess(decoded))
      if (Exit.isSuccess(decoded) && decoded.value._tag === 'StageChunk') assert.deepStrictEqual([...(decoded.value.files[0]?.content ?? [])], [...source])

      const release = yield* encodeCoordinator({ _tag: 'Release', snapshotId: 's' })
      assert.strictEqual(typeof release, 'string', 'a frame with no bytes is the JSON text it always was')
      // The same text delivered as bytes is read too.
      assert.isTrue(Exit.isSuccess(yield* decodeCoordinator(text(String(release)))))
    }),
  )

  it.effect('a truncated or lying binary frame is refused, never read past its end or inflated past what it declares', () =>
    Effect.gen(function* () {
      const frame = yield* encodeCoordinator({ _tag: 'Blobs', requestId: 'r3', snapshotId: 's', blobs: [{ hash: 'h', content: source }] })
      if (typeof frame === 'string') return assert.fail('expected a binary frame')
      assert.isTrue(Exit.isFailure(yield* decodeCoordinator(frame.subarray(0, frame.byteLength - 10))), 'a truncated frame fails')
      // A header that understates what its packed section inflates to: the inflate stops at the declared size.
      const headerLength = new DataView(frame.buffer, frame.byteOffset).getUint32(3)
      const header = new TextDecoder().decode(frame.subarray(7, 7 + headerLength))
      const lying = new TextEncoder().encode(header.replace(`,${source.byteLength},true]`, `,${10 ** (String(source.byteLength).length - 1)},true]`))
      assert.notStrictEqual(new TextDecoder().decode(lying), header, 'the forged header declares a smaller section')
      assert.strictEqual(lying.byteLength, headerLength)
      const forged = Uint8Array.from(frame)
      forged.set(lying, 7)
      const refused = yield* decodeCoordinator(forged)
      assert.isTrue(Exit.isFailure(refused), 'a frame that inflates past its header fails')
    }),
  )
})
