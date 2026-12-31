import { contribute } from '@notrecode/kernel/contribution'
import { type InvokeError } from '@notrecode/kernel/errors'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type ModelMessage, type ModelRequest, modelsInvoke, modelsList, type UserAttachment } from '@notrecode/models/contracts'
import { Effect, Option, Result, Schema } from 'effect'
import { Base64 } from 'effect/encoding'
import { type Artifact, artifactIdOf, type ArtifactIdInvalid, type ArtifactNotFound, type ArtifactStorageFailure } from './contracts.ts'
import { type ImageSize, imageSizeOf } from '@notrecode/runtime-contracts/image-size'
import { isTextual } from './sniff.ts'

/** `ArtifactIdInvalid` is unreachable here (an attachment carries the full artifact id) but part of what `artifacts.get` fails with. */
type Get = (
  id: string,
) => Effect.Effect<
  { readonly artifact: Artifact; readonly base64: string | null },
  ArtifactNotFound | ArtifactIdInvalid | ArtifactStorageFailure | InvokeError,
  Kernel
>

/**
 * What every vision provider accepts in one request, from the strictest of them (2026-12): Anthropic reads 100 images
 * per request (600 on 1M-context models), at most 8000 px a side, and above 20 images rejects any wider than 2000 px;
 * Bedrock takes 5 MB per encoded image; Gemini's inline data stops at 20 MB per request. OpenAI reads 500 images.
 */
const providerImageCap = 100
const maxImageSide = 8000
const manyImages = 20
const manyImageSide = 2000
const maxImageChars = 5 * 1024 * 1024
const maxRequestImageChars = 20 * 1024 * 1024
/** A larger file is never read for a model request: nothing in it could be sent whole, and every step would read it again. */
export const maxResolvedBytes = 45 * 1024 * 1024
/** Base64 characters decoded to find an image's pixel size: a JPEG's frame header can sit behind 64 KB of EXIF. */
const headerChars = 256 * 1024

interface Image {
  readonly key: string
  readonly messageIndex: number
  readonly uri: string
  /** Encoded (base64) length: what the provider limits. */
  readonly chars: number
  readonly pixels: ImageSize | undefined
}

const longSide = (image: Image) => (image.pixels === undefined ? 0 : Math.max(image.pixels.width, image.pixels.height))
const tooLarge = (image: Image) => image.chars > maxImageChars || longSide(image) > maxImageSide

/** The newest images, newest first, that fit `budget` images and the request's encoded bytes. */
const newestWithin = (images: ReadonlyArray<Image>, budget: number) => {
  const picked: Array<Image> = []
  let chars = 0
  for (const image of images.toReversed()) {
    if (picked.length >= budget) break
    if (chars + image.chars > maxRequestImageChars) continue
    picked.push(image)
    chars += image.chars
  }
  return picked
}

/**
 * The images one request carries. Above `manyImages`, every image must be at most `manyImageSide` wide, so a request
 * either keeps the newest `manyImages` of any size or the small ones only, whichever sends more; the rest go in the
 * agent's following requests through `artifacts.get`.
 */
const withinProviderLimits = (images: ReadonlyArray<Image>, budget: number): ReadonlyArray<Image> => {
  const picked = newestWithin(images, budget)
  if (picked.length <= manyImages || picked.every(image => longSide(image) <= manyImageSide)) return picked
  const small = newestWithin(
    images.filter(image => longSide(image) <= manyImageSide),
    budget,
  )
  return small.length > manyImages ? small : picked.slice(0, manyImages)
}

/** What a model can be sent as a file part (vision models); the models plugin describes them to others. */
const viewable: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf'])

const ArtifactLike = Schema.Struct({ uri: Schema.String, mediaType: Schema.String, name: Schema.optionalKey(Schema.NullOr(Schema.String)) })
const isArtifactLike = Schema.is(ArtifactLike)

/** Artifact references a tool result carries (`artifacts.put` returns one; `artifacts.get` nests it), up to three levels deep. */
const artifactsIn = (value: Schema.Json, depth = 0): ReadonlyArray<typeof ArtifactLike.Type> => {
  if (depth > 3 || value === null || typeof value !== 'object') return []
  if (Array.isArray(value)) return value.flatMap(item => artifactsIn(item, depth + 1))
  if (isArtifactLike(value) && artifactIdOf(value.uri) !== undefined) return [value]
  return Object.values(value).flatMap(item => artifactsIn(item, depth + 1))
}

/** The vision plugin's operation, named by id so this plugin works without it: a blind model is pointed at it when loaded. */
const lookOperation = 'vision.look'

/**
 * Whether `model` reads images, and whether a blind one can ask `vision.look` instead: then each image becomes a notice
 * naming the tool and the artifact, never a file part the provider would turn into "switch model".
 */
const sightOf = Effect.fn('artifacts model sight')(function* (model: string) {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation(lookOperation)))) return { blindWithLook: false }
  const listed = yield* kernel.invoke(modelsList, {}).pipe(Effect.orElseSucceed(() => []))

  const known = listed.find(candidate => candidate.id === model)
  return { blindWithLook: known !== undefined && known.vision !== true }
})

const sizeLabel = (size: number) => (size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${Math.round(size / 1024)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`)

/**
 * Resolves `artifact:` references in a model request just before the provider sees it: images and PDFs become file
 * parts (every image of the newest message that has any, up to the provider cap, and at least the most recent
 * `maxImagesPerRequest` overall), text is inlined up to `maxInlineTextChars`, anything else and missing
 * artifacts become a one-line description with what to do. Images a tool result points at (a screenshot the agent
 * stored) are attached in a user turn right after that result, so the model sees what its tool produced.
 */
export const modelsAttachments = (options: {
  readonly get: Get
  readonly maxInlineTextChars: number
  readonly maxImagesPerRequest: number
  /** Operation ids or model tool names whose results may attach the artifact images they carry. */
  readonly toolAllowlist: ReadonlyArray<string>
  /** When set, a resolved user attachment is written into the thread workspace and its relative path named to the model. */
  readonly materialize?: ((artifact: Artifact) => Effect.Effect<string | undefined, never, Kernel>) | undefined
}) => {
  const resolveRequest = (request: ModelRequest) =>
    Effect.gen(function* () {
      const withToolImages = attachToolArtifacts(request.messages, options.toolAllowlist)
      const refs = withToolImages.flatMap(message =>
        message.role === 'user'
          ? (message.attachments ?? []).filter(attachment => attachment._tag === 'Ref' && artifactIdOf(attachment.uri) !== undefined)
          : [],
      )
      if (refs.length === 0) return withToolImages === request.messages ? request : { ...request, messages: withToolImages }
      const uris = [...new Set(refs.flatMap(ref => (ref._tag === 'Ref' ? [ref.uri] : [])))]
      const results = yield* Effect.forEach(
        uris,
        uri =>
          options.get(artifactIdOf(uri) ?? '').pipe(
            Effect.map((found): { readonly artifact: Artifact; readonly base64: string | null } | string => ({
              artifact: found.artifact,
              base64: found.base64,
            })),
            Effect.catch(error => Effect.succeed(error._tag === 'ArtifactNotFound' ? 'it was removed or pruned' : 'it could not be read')),
          ),
        { concurrency: 4 },
      )
      const loaded = new Map(uris.map((uri, index) => [uri, results[index]] as const))
      const materialized = new Map<string, string>()
      if (options.materialize !== undefined) {
        const requested = request.messages.flatMap(message =>
          message.role === 'user'
            ? (message.attachments ?? []).flatMap(attachment =>
                attachment._tag === 'Ref' && artifactIdOf(attachment.uri) !== undefined ? [attachment.uri] : [],
              )
            : [],
        )
        const materialize = options.materialize
        const paths = yield* Effect.forEach([...new Set(requested)], uri => {
          const found = loaded.get(uri)
          if (found === undefined || typeof found === 'string') return Effect.succeed(undefined)
          return materialize(found.artifact).pipe(
            Effect.orElseSucceed(() => undefined),
            Effect.map(path => (path === undefined ? undefined : ([uri, path] as const))),
          )
        })
        for (const entry of paths) if (entry !== undefined) materialized.set(entry[0], entry[1])
      }
      const sight = yield* sightOf(request.model)

      // Images are what the store holds, not what a reference claims to be; the newest of them win the budget.
      const images = withToolImages.flatMap((message, messageIndex) =>
        message.role === 'user' && message.attachments !== undefined
          ? message.attachments.flatMap((attachment, attachmentIndex): ReadonlyArray<Image> => {
              if (attachment._tag !== 'Ref' || artifactIdOf(attachment.uri) === undefined) return []
              const found = loaded.get(attachment.uri)
              if (found === undefined || typeof found === 'string' || !viewable.has(found.artifact.mediaType) || found.base64 === null) return []
              const head = Base64.decode(found.base64.slice(0, headerChars))
              const pixels = Result.isSuccess(head) ? imageSizeOf(head.success) : undefined
              return [{ key: `${messageIndex}:${attachmentIndex}`, messageIndex, uri: attachment.uri, chars: found.base64.length, pixels }]
            })
          : [],
      )
      const readable = images.filter(image => !tooLarge(image))
      // Every distinct image of the newest message that has any is what the person just sent: it always fits the budget.
      const newest = readable.at(-1)?.messageIndex
      const newestCount = new Set(readable.filter(image => image.messageIndex === newest).map(image => image.uri)).size
      const budget = options.maxImagesPerRequest === 0 ? 0 : Math.min(providerImageCap, Math.max(options.maxImagesPerRequest, newestCount))
      const sent = withinProviderLimits(readable, budget)
      const sendable = new Set(sent.map(image => image.key))
      const sentUris = new Set(sent.map(image => image.uri))
      const imageOf = new Map(images.map(image => [image.key, image] as const))
      const messages = withToolImages.map((message, messageIndex): ModelMessage => {
        if (message.role !== 'user' || message.attachments === undefined) return message
        const kept: Array<UserAttachment> = []
        const notes: Array<string> = []
        for (const [attachmentIndex, attachment] of message.attachments.entries()) {
          if (attachment._tag !== 'Ref' || artifactIdOf(attachment.uri) === undefined) {
            kept.push(attachment)
            continue
          }
          const label = `${attachment.imageRef === undefined ? '' : `${attachment.imageRef}: `}${attachment.name ?? attachment.uri}`
          const workspacePath = materialized.get(attachment.uri)
          if (workspacePath !== undefined)
            notes.push(`[attachment ${label} is also a file in this workspace at \`${workspacePath}\`; shell.run and fs.read reach the same bytes]`)
          const found = loaded.get(attachment.uri)
          if (found === undefined || typeof found === 'string') {
            notes.push(`[attachment ${label} (${attachment.mediaType}) unavailable: ${found ?? 'it could not be read'}; ask the person to attach it again]`)
            continue
          }
          const artifact = found.artifact
          if (sight.blindWithLook && artifact.mediaType.startsWith('image/')) {
            notes.push(
              `[image ${label} (${artifact.mediaType}, ${sizeLabel(artifact.size)}) not shown: ${request.model} cannot read images; call vision_look with image "${artifact.id}" and your question to have a model with vision describe it]`,
            )
            continue
          }
          if (artifact.size > maxResolvedBytes) {
            notes.push(
              `[attachment ${label} (${artifact.mediaType}, ${sizeLabel(artifact.size)}) is too large to send to a model; read it with a tool: artifacts.get ${artifact.id} with include "text" reads a text file part by part]`,
            )
            continue
          }
          if (viewable.has(artifact.mediaType)) {
            const image = imageOf.get(`${messageIndex}:${attachmentIndex}`)
            if (image === undefined || !sendable.has(image.key) || found.base64 === null) {
              const described = `${label} (${sizeLabel(artifact.size)}${image?.pixels === undefined ? '' : `, ${image.pixels.width}×${image.pixels.height} px`})`
              notes.push(
                image !== undefined && tooLarge(image)
                  ? `[image ${described} too large for a model to read: providers take at most ${maxImageSide} px a side and ${sizeLabel(maxImageChars)} encoded; shrink a copy with a tool and attach that]`
                  : messageIndex === newest && budget > 0 && !sentUris.has(attachment.uri)
                    ? `[image ${described} not sent with this request: it already carries ${sent.length} images, what every vision provider accepts together; call artifacts.get ${artifact.id} to view it]`
                    : `[earlier image ${described} omitted to bound the prompt; artifacts.get ${artifact.id} shows it again]`,
              )
              continue
            }
            const file = { _tag: 'File' as const, mediaType: artifact.mediaType, data: found.base64 }
            const namedFile = artifact.name === null ? file : { ...file, name: artifact.name }
            kept.push(attachment.imageRef === undefined ? namedFile : { ...namedFile, imageRef: attachment.imageRef })
            continue
          }
          if (isTextual(artifact.mediaType) && found.base64 !== null) {
            const bytes = Base64.decode(found.base64)
            const text = Result.isSuccess(bytes) ? new TextDecoder().decode(bytes.success) : ''
            const clipped =
              text.length > options.maxInlineTextChars
                ? `${text.slice(0, options.maxInlineTextChars)}\n[${text.length - options.maxInlineTextChars} more characters not inlined: read them with artifacts.get ${artifact.id} with include "text" and offset ${options.maxInlineTextChars}]`
                : text
            notes.push(`<file name="${artifact.name ?? artifact.id}" type="${artifact.mediaType}">\n${clipped}\n</file>`)
            continue
          }
          notes.push(
            `[attachment ${label} (${artifact.mediaType}, ${sizeLabel(artifact.size)}) cannot be sent to a model; ask for a text, image or PDF version, or read it with a tool]`,
          )
        }
        const content = notes.length === 0 ? message.content : `${message.content}\n\n${notes.join('\n\n')}`
        return kept.length === 0 ? { role: 'user', content } : { role: 'user', content, attachments: kept }
      })
      return { ...request, messages }
    }).pipe(Effect.withSpan('artifacts resolve', { attributes: { model: request.model } }))

  return [contribute(modelsInvoke).prepare({ name: 'resolve-attachments', map: resolveRequest })]
}

const asToolName = (operationId: string) => operationId.replaceAll(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)

/**
 * After each tool message whose results point at viewable artifacts, a user turn carrying them as references. Only
 * allowlisted tools' results are scanned: an artifact-like object in any other tool output is data, never attached.
 */
const attachToolArtifacts = (messages: ReadonlyArray<ModelMessage>, allowed: ReadonlyArray<string>): ReadonlyArray<ModelMessage> => {
  if (!messages.some(message => message.role === 'tool')) return messages
  const allowedNames = new Set(allowed.flatMap(entry => [entry, asToolName(entry)]))
  const out: Array<ModelMessage> = []
  let changed = false
  let pending: { readonly content: string; readonly attachments: ReadonlyArray<UserAttachment> } | undefined
  for (const message of messages) {
    if (pending !== undefined) {
      // Merged into the following user turn, so two user turns never follow each other.
      if (message.role === 'user')
        out.push({ role: 'user', content: `${pending.content}\n\n${message.content}`, attachments: [...pending.attachments, ...(message.attachments ?? [])] })
      else out.push({ role: 'user', content: pending.content, attachments: pending.attachments }, message)
      pending = undefined
      if (message.role === 'user') continue
    } else out.push(message)
    if (message.role !== 'tool') continue
    const found = message.content.flatMap(result =>
      allowedNames.has(result.name) ? artifactsIn(result.result).map(artifact => ({ tool: result.name, artifact })) : [],
    )
    const refs = found.filter(item => viewable.has(item.artifact.mediaType))
    if (refs.length === 0) continue
    changed = true
    const attachments: Array<UserAttachment> = refs.map(item => ({
      _tag: 'Ref',
      uri: item.artifact.uri,
      mediaType: item.artifact.mediaType,
      ...(item.artifact.name === undefined || item.artifact.name === null ? {} : { name: item.artifact.name }),
    }))
    pending = { content: `Files produced by ${[...new Set(refs.map(item => item.tool))].join(', ')}:`, attachments }
  }
  if (pending !== undefined) out.push({ role: 'user', content: pending.content, attachments: pending.attachments })
  return changed ? out : messages
}
