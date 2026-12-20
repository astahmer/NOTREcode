import { Data, Effect, Option, Record, Result, Schema } from 'effect'

/**
 * How a fleet frame crosses the WebSocket. A frame with no bytes in it (`Hello`, `RunStream`, `Output`…) is JSON text, as
 * it always was. A frame that carries file content (`Blobs`, `StageChunk`, `Changed`) or a port tunnel's bytes
 * (`TunnelData`) is one binary WebSocket frame:
 *
 *     "NW" 0x01 | u32 header length | header (UTF-8 JSON) | section 0 | section 1 | …
 *
 * The header is the message as JSON with each `Uint8Array` replaced by `{"$bytes": n}`, plus where part `n` lies: which
 * section, at what offset of that section once inflated. The content itself is never base64 (a third more bytes, and a
 * string the size of the batch built on the event loop). Compressible parts are grouped into sections of about
 * `groupBytes` and each section is deflated on its own, all of them at once and off the event loop (`CompressionStream`
 * runs on the thread pool): one deflate of a whole 8 MiB batch was three times slower for the same ratio. Content that is
 * already compressed (gzip, zip, images, fonts…) goes in one section as it is, because deflating it again costs CPU and
 * gains nothing.
 */

const magic = Uint8Array.of(0x4e, 0x57, 0x01)
const prefixBytes = magic.byteLength + 4

/** Compressible content per deflated section: big enough for deflate's window to pay, small enough to spread over threads. */
const groupBytes = 1024 * 1024

/** Below this, a section is sent as it is: deflate's framing and the round trip to the thread pool cost more. */
const minDeflateBytes = 1024

/**
 * The most one frame may inflate to. A batch is at most `blobBatchBytes` of content (8 MiB by default) plus one file larger
 * than that, and a snapshot refuses files past its own cap; this bound only stops a corrupt or hostile frame from growing
 * this process without limit.
 */
const maxFrameBytes = 1024 * 1024 * 1024

const compressedSignatures: ReadonlyArray<{ readonly offset: number; readonly bytes: ReadonlyArray<number> }> = [
  { offset: 0, bytes: [0x1f, 0x8b] }, // gzip
  { offset: 0, bytes: [0x50, 0x4b, 0x03, 0x04] }, // zip, jar, docx, vsix…
  { offset: 0, bytes: [0x28, 0xb5, 0x2f, 0xfd] }, // zstd
  { offset: 0, bytes: [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00] }, // xz
  { offset: 0, bytes: [0x42, 0x5a, 0x68] }, // bzip2
  { offset: 0, bytes: [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c] }, // 7z
  { offset: 0, bytes: [0x89, 0x50, 0x4e, 0x47] }, // png
  { offset: 0, bytes: [0xff, 0xd8, 0xff] }, // jpeg
  { offset: 0, bytes: [0x47, 0x49, 0x46, 0x38] }, // gif
  { offset: 8, bytes: [0x57, 0x45, 0x42, 0x50] }, // webp (RIFF....WEBP)
  { offset: 4, bytes: [0x66, 0x74, 0x79, 0x70] }, // mp4, mov, heic, avif (....ftyp)
  { offset: 0, bytes: [0x77, 0x4f, 0x46, 0x46] }, // woff
  { offset: 0, bytes: [0x77, 0x4f, 0x46, 0x32] }, // woff2
  { offset: 0, bytes: [0x4f, 0x67, 0x67, 0x53] }, // ogg
  { offset: 0, bytes: [0x49, 0x44, 0x33] }, // mp3 with an ID3 tag
]

/** True when `content` starts like a format that is compressed already. */
const alreadyCompressed = (content: Uint8Array) =>
  compressedSignatures.some(
    signature =>
      content.byteLength >= signature.offset + signature.bytes.length && signature.bytes.every((byte, index) => content[signature.offset + index] === byte),
  )

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

const Header = Schema.Struct({
  /** Per section: bytes on the wire, bytes once inflated, and whether it was deflated. */
  sections: Schema.Array(Schema.Tuple([Schema.Int, Schema.Int, Schema.Boolean])),
  /** Per part: its section, its offset in that section once inflated, its length. */
  parts: Schema.Array(Schema.Tuple([Schema.Int, Schema.Int, Schema.Int])),
  message: Schema.Json,
})
const decodeHeader = Schema.decodeUnknownSync(Schema.fromJsonString(Header))

const concat = (parts: ReadonlyArray<Uint8Array>, total: number) => {
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

/** Runs `bytes` through a web compression stream; `limit` caps what it may produce. */
const through = async (bytes: Uint8Array<ArrayBuffer>, stream: CompressionStream | DecompressionStream, limit: number): Promise<Uint8Array> => {
  const writer = stream.writable.getWriter()
  const written = writer.write(bytes).then(() => writer.close())
  // A failed write also errors the readable side, which is where the failure is reported.
  written.catch(() => undefined)
  const reader = stream.readable.getReader()
  const chunks: Array<Uint8Array> = []
  let total = 0
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    total += next.value.byteLength
    if (total > limit) {
      await reader.cancel()
      throw new Error(`a fleet frame section inflates past the ${limit} bytes its header declares`)
    }
    chunks.push(next.value)
  }
  await written
  return concat(chunks, total)
}

/** A message as its schema encodes it: JSON, with bytes where file content goes. */
type WireValue = Schema.Json | Uint8Array | undefined | ReadonlyArray<WireValue> | { readonly [key: string]: WireValue }

/** The same message once its bytes are taken out: JSON text can hold it (an undefined field is left out). */
type WireJson = Schema.Json | undefined | ReadonlyArray<WireJson> | { readonly [key: string]: WireJson }

/**
 * Replaces each `Uint8Array` in `value` with `{"$bytes": n}`, `n` its index in `parts`. A walk and not a `JSON.stringify`
 * replacer: a Node `Buffer` (what a file read returns) has a `toJSON` that runs before any replacer sees it.
 */
// oxlint-disable-next-line antislop/no-unknown-parameters -- a codec walks what any message schema encoded (`WorkspaceOp.input` is `unknown` there too); that schema parses the result on the other end
const takeParts = (value: unknown, parts: Array<Uint8Array>): WireJson => {
  if (value instanceof Uint8Array) {
    parts.push(value)
    return { $bytes: parts.length - 1 }
  }
  if (Array.isArray(value)) return value.map(item => takeParts(item, parts))
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) return value
  if (typeof value !== 'object') return undefined
  return Record.map({ ...value }, item => takeParts(item, parts))
}

/** Puts each `{"$bytes": n}` the encoder left in the message back as part `n`. */
const restoreParts = (value: Schema.Json, parts: ReadonlyArray<Uint8Array>): WireValue => {
  if (isList(value)) return value.map(item => restoreParts(item, parts))
  if (typeof value !== 'object' || value === null) return value
  const reference = value['$bytes']
  if (typeof reference === 'number' && Object.keys(value).length === 1) {
    const part = parts[reference]
    if (part === undefined) throw new Error(`a fleet frame names part ${reference}, which it does not carry`)
    return part
  }
  return Record.map(value, item => restoreParts(item, parts))
}

/** `Array.isArray` for readonly arrays, which its own signature does not narrow. */
const isList = <T>(value: T | ReadonlyArray<T>): value is ReadonlyArray<T> => Array.isArray(value)

/** Parts placed in sections: what each section holds before deflate, and where each part lies. */
const layOut = (parts: ReadonlyArray<Uint8Array>) => {
  const groups: Array<{ readonly members: Array<Uint8Array>; bytes: number; readonly compressible: boolean }> = []
  const raw = { members: new Array<Uint8Array>(), bytes: 0, compressible: false }
  let open: (typeof groups)[number] | undefined
  const refs = parts.map((part): [section: number, offset: number, length: number] => {
    const compressible = !alreadyCompressed(part)
    if (!compressible) {
      if (raw.members.length === 0) groups.push(raw)
      raw.members.push(part)
      raw.bytes += part.byteLength
      return [groups.indexOf(raw), raw.bytes - part.byteLength, part.byteLength]
    }
    if (open === undefined || open.bytes + part.byteLength > groupBytes) {
      open = { members: [], bytes: 0, compressible: true }
      groups.push(open)
    }
    open.members.push(part)
    open.bytes += part.byteLength
    return [groups.indexOf(open), open.bytes - part.byteLength, part.byteLength]
  })

  return { groups, refs }
}

/** One section on the wire: deflated when that makes it smaller, as it is otherwise. */
const packSection = async (members: ReadonlyArray<Uint8Array>, bytes: number, compressible: boolean) => {
  const plain = concat(members, bytes)
  if (!compressible || bytes < minDeflateBytes) return { wire: plain, bytes, deflated: false }
  const deflated = await through(plain, new CompressionStream('deflate-raw'), Number.POSITIVE_INFINITY)
  // Content that would not shrink (random bytes no signature caught) travels as it is.
  return deflated.byteLength < bytes ? { wire: deflated, bytes, deflated: true } : { wire: plain, bytes, deflated: false }
}

/**
 * Encodes `message` for the wire: JSON text when it carries no bytes, a binary frame otherwise. The deflates run off the
 * event loop, so the effect is asynchronous; what stays on the loop is the header JSON and copying the content.
 */
export const makeFrameEncoder = <A, I>(schema: Schema.Codec<A, I>) => {
  const encode = Schema.encodeSync(schema)
  return (message: A): Effect.Effect<string | Uint8Array> =>
    Effect.suspend((): Effect.Effect<string | Uint8Array> => {
      const parts: Array<Uint8Array> = []
      const json = JSON.stringify(takeParts(encode(message), parts))
      if (parts.length === 0) return Effect.succeed(json)
      const { groups, refs } = layOut(parts)
      return Effect.promise(() => Promise.all(groups.map(group => packSection(group.members, group.bytes, group.compressible)))).pipe(
        Effect.map(sections => {
          const header = textEncoder.encode(
            `{"sections":${JSON.stringify(sections.map(section => [section.wire.byteLength, section.bytes, section.deflated]))},"parts":${JSON.stringify(refs)},"message":${json}}`,
          )
          const frame = new Uint8Array(prefixBytes + header.byteLength + sections.reduce((total, section) => total + section.wire.byteLength, 0))
          frame.set(magic, 0)
          new DataView(frame.buffer).setUint32(magic.byteLength, header.byteLength)
          frame.set(header, prefixBytes)
          let offset = prefixBytes + header.byteLength
          for (const section of sections) {
            frame.set(section.wire, offset)
            offset += section.wire.byteLength
          }
          return frame
        }),
      )
    })
}

const isBinaryFrame = (frame: Uint8Array) => frame.byteLength >= prefixBytes && magic.every((byte, index) => frame[index] === byte)

/** Reads a binary frame back into the plain value its encoder walked. */
const readBinaryFrame = async (frame: Uint8Array): Promise<WireValue> => {
  const headerEnd = prefixBytes + new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(magic.byteLength)
  const header = decodeHeader(textDecoder.decode(frame.subarray(prefixBytes, headerEnd)))
  if (header.sections.reduce((total, [, bytes]) => total + bytes, 0) > maxFrameBytes) throw new Error(`a fleet frame declares more than ${maxFrameBytes} bytes`)
  let offset = headerEnd
  const wire = header.sections.map(([wireBytes]) => {
    const section = frame.subarray(offset, offset + wireBytes)
    offset += wireBytes
    return section
  })
  if (offset !== frame.byteLength) throw new Error('a fleet frame does not end where its header says')
  const sections = await Promise.all(
    header.sections.map(([, bytes, deflated], index) => {
      const section = wire[index] ?? new Uint8Array(0)
      return deflated ? through(section.slice(), new DecompressionStream('deflate-raw'), bytes) : Promise.resolve(section)
    }),
  )
  const parts = header.parts.map(([index, start, length]) => {
    const section = sections[index]
    if (section === undefined || start < 0 || length < 0 || start + length > section.byteLength) throw new Error('a fleet frame part lies outside its section')
    return section.subarray(start, start + length)
  })

  return restoreParts(header.message, parts)
}

/** A frame tag as the protocol names them: anything else in `_tag` is content, and stays out of a log line. */
const Tagged = Schema.Struct({ _tag: Schema.String.check(Schema.isPattern(/^[A-Z][A-Za-z]{0,39}$/u)) })
const taggedJson = Schema.decodeUnknownOption(Schema.fromJsonString(Tagged))
const taggedHeader = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ message: Tagged })))

/** The `_tag` of a frame's message: off the header alone for a binary frame this module wrote, off its JSON otherwise. */
const tagOf = (frame: string | Uint8Array): Option.Option<string> => {
  if (typeof frame === 'string') return Option.map(taggedJson(frame), message => message._tag)
  if (!isBinaryFrame(frame)) return Option.map(taggedJson(textDecoder.decode(frame)), message => message._tag)
  const headerEnd = prefixBytes + new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(magic.byteLength)
  if (headerEnd > frame.byteLength) return Option.none()
  return Option.map(taggedHeader(textDecoder.decode(frame.subarray(prefixBytes, headerEnd))), header => header.message._tag)
}

/** `Blobs binary frame of 1234 bytes`: the tag when one reads, whether the frame came as text or binary, and its size. */
const describeFrame = (frame: string | Uint8Array): string => {
  const kind = typeof frame === 'string' ? 'text' : 'binary'
  const bytes = typeof frame === 'string' ? textEncoder.encode(frame).byteLength : frame.byteLength
  return `${Option.getOrElse(tagOf(frame), () => 'untagged')} ${kind} frame of ${bytes} bytes`
}

/**
 * A frame that did not decode, as a log line or a close reason may name it: `frame` is its tag, kind and size, never its
 * content, which can be a file or a sealed secret. Why its schema refused it stays out for the same reason.
 */
export class UnreadableFrame extends Data.TaggedError('UnreadableFrame')<{ readonly frame: string }> {
  override get message(): string {
    return `cannot decode a ${this.frame}`
  }
}

/**
 * Decodes one frame read from the socket into `schema`'s type, or an `UnreadableFrame` naming it. A text frame is JSON; a
 * binary frame this module wrote is inflated off the event loop and its parts put back where the header points; any other
 * binary frame is read as UTF-8 JSON, which is what a text frame delivered as bytes is.
 */
export const makeFrameDecoder = <A, I>(schema: Schema.Codec<A, I>) => {
  const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(schema))
  const decodeValue = Schema.decodeUnknownEffect(schema)
  return (frame: string | Uint8Array): Effect.Effect<Result.Result<A, UnreadableFrame>> => {
    const decoded: Effect.Effect<A, unknown> =
      typeof frame === 'string'
        ? decodeJson(frame)
        : isBinaryFrame(frame)
          ? Effect.tryPromise(() => readBinaryFrame(frame)).pipe(Effect.flatMap(value => decodeValue(value)))
          : Effect.suspend(() => decodeJson(textDecoder.decode(frame)))
    return Effect.result(Effect.mapError(decoded, () => new UnreadableFrame({ frame: describeFrame(frame) })))
  }
}
