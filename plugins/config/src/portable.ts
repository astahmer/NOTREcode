import { Effect, Result, Schema } from 'effect'
import { Base64Url } from 'effect/encoding'
import { ConfigExport, ConfigImportInvalid, configExportFormat, configExportVersion } from './contracts.ts'

/** Share strings start with the document version, so a future format can be told apart before it is decoded. */
const sharePrefix = `notre${configExportVersion}.`

const bytesOf = (stream: ReadableStream<Uint8Array>) =>
  Effect.promise(() => new Response(stream).arrayBuffer()).pipe(Effect.map(buffer => new Uint8Array(buffer)))

const sourceOf = (bytes: Uint8Array) => new Blob([new Uint8Array(bytes)]).stream()

/** `CompressionStream` is a web platform API: the same code compresses on Node, Bun, workerd and in the browser. */
const gzip = (bytes: Uint8Array) => bytesOf(sourceOf(bytes).pipeThrough(new CompressionStream('gzip')))

const gunzip = (bytes: Uint8Array) =>
  Effect.tryPromise({
    try: () => new Response(sourceOf(bytes).pipeThrough(new DecompressionStream('gzip'))).arrayBuffer(),
    catch: cause => importInvalid(`the share string is not a gzip document: ${cause instanceof Error ? cause.message : String(cause)}`),
  }).pipe(Effect.map(buffer => new Uint8Array(buffer)))

const importInvalid = (problem: string) =>
  new ConfigImportInvalid({
    message: problem,
    hint: 'Pass the JSON `notre config export` printed, or its whole `notre1.` share string; re-export it if it was cut.',
  })

/** `<prefix><base64url(gzip(json))>`: one line to paste into a chat or an issue. */
const pack = (prefix: string, document: Schema.Json) =>
  Effect.map(gzip(new TextEncoder().encode(JSON.stringify(document))), compressed => `${prefix}${Base64Url.encode(compressed)}`)

/** The JSON inside a `pack` string, before any Schema: the caller decodes it against its own format. */
const unpack = Effect.fn('config unpack')(function* (prefix: string, share: string) {
  const trimmed = share.trim()
  if (!trimmed.startsWith(prefix)) return yield* importInvalid(`a share string starts with ${prefix}`)
  const compressed = Base64Url.decode(trimmed.slice(prefix.length))
  if (Result.isFailure(compressed)) return yield* importInvalid('the share string is not base64url')
  const text = new TextDecoder().decode(yield* gunzip(compressed.success))
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(text).pipe(
    Effect.mapError(() => importInvalid('the share string holds no JSON')),
  )
})

const encodeShare = (document: ConfigExport) => pack(sharePrefix, document)

const decodeExport = Schema.decodeUnknownEffect(ConfigExport)

/** A document as JSON, from a file, stdin or the `document` input: checked against the versioned format once, here. */
// oxlint-disable-next-line antislop/no-unknown-parameters -- the decoder entry: a file, stdin or the `document` input arrives as any JSON
const decodeDocument = Effect.fn('document decode')(function* (input: unknown) {
  if (
    typeof input === 'object' &&
    input !== null &&
    'format' in input &&
    input.format === configExportFormat &&
    'version' in input &&
    input.version !== configExportVersion
  )
    return yield* new ConfigImportInvalid({
      message: `this document is ${configExportFormat} version ${String(input.version)}; this installation reads version ${configExportVersion}`,
      hint: 'Update NOTREcode on this side, or export again from the other side with a matching version.',
    })
  return yield* decodeExport(input).pipe(Effect.mapError(error => importInvalid(`not a ${configExportFormat} document: ${error.message}`)))
})

const decodeShare = (share: string) => Effect.flatMap(unpack(sharePrefix, share), decodeDocument)

export { SecretReferences } from '@notrecode/runtime-contracts/secret-reference'

/** The shareable forms of an export: the versioned JSON document and its `notre1.` string. */
export class ConfigShare {
  static readonly prefix = sharePrefix
  static readonly encode = encodeShare
  static readonly decode = decodeShare
  static readonly decodeDocument = decodeDocument
  static readonly pack = pack
  static readonly unpack = unpack
}
