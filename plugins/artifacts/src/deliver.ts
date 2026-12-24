import { credentialKindsIn } from '@notrecode/runtime-contracts/text'
import { Effect, Result } from 'effect'
import { ArtifactRejected, type DeliverInputFile } from './contracts.ts'
import type { LocalFile } from './local-source.ts'
import { isTextual, sniffMediaType } from './sniff.ts'

/**
 * Reading the files of one `artifacts.deliver` call: all of them are read and checked before the first is stored, and
 * every refusal is named at once, so an agent fixes a call in one more try and no half delivery reaches the thread.
 *
 * A delivery puts a Download button in front of a person, on any machine that shows the thread, so it refuses what looks
 * like a credential: by the path's names (the one given, and the one it really is behind a link), then by content.
 */

/** Names that hold credentials wherever they sit. `.env*` is what the file tools refuse too (`tools-core`, `envFile`). */
const secretNames: ReadonlyArray<RegExp> = [
  /^\.env(?:\..*)?$/iu,
  /^id_(?:rsa|dsa|ecdsa|ed25519)$/iu,
  /^\.(?:netrc|npmrc|pgpass|git-credentials|htpasswd)$/iu,
  /^credentials(?:\.json)?$/iu,
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/iu,
]

/** Folders whose every file is a credential or sits next to one. */
const secretFolders: ReadonlySet<string> = new Set(['.ssh', '.aws', '.gnupg', '.kube'])

/** Whether a path or a bare name is one that holds credentials. */
export const isSecretPath = (path: string): boolean => {
  const segments = path.split(/[\\/]/u).filter(segment => segment !== '')
  const name = segments.at(-1) ?? ''
  return secretNames.some(pattern => pattern.test(name)) || segments.slice(0, -1).some(segment => secretFolders.has(segment.toLowerCase()))
}

/** How much text one file's content check reads: the pattern scan runs on the server's own thread. */
const scannedBytes = 10 * 1024 * 1024

/** One file read and checked, ready to store. */
export interface ReadyFile {
  readonly bytes: Uint8Array
  readonly name: string
  readonly mediaType: string
  readonly note: string | null
  readonly source: string | null
}

const refuse = (reason: ArtifactRejected['reason'], message: string, hint: string) => new ArtifactRejected({ reason, message, hint })

const secretHint = 'Deliver a copy without the credential. The person can copy the original on the machine itself.'

type ReadLocal<R> = (input: { readonly path: string; readonly maxBytes: number }) => Effect.Effect<LocalFile, ArtifactRejected, R>

const readOne = Effect.fn('deliver read')(function* <R>(options: {
  readonly file: DeliverInputFile
  readonly maxBytes: number
  readonly read: ReadLocal<R> | undefined
}): Effect.fn.Return<ReadyFile, ArtifactRejected, R> {
  const { file, maxBytes, read } = options
  if ((file.path === undefined) === (file.text === undefined))
    return yield* refuse(
      'invalid-source',
      file.path === undefined ? 'no source was given' : 'both path and text were given',
      'Give exactly one of path or text.',
    )
  if ([file.path, file.name].some(named => named !== undefined && isSecretPath(named)))
    return yield* refuse('secret', 'its name is one that holds credentials', secretHint)
  const loaded = yield* Effect.gen(function* () {
    if (file.text !== undefined) {
      if (file.name === undefined) return yield* refuse('invalid-source', 'text was given without a name', 'Name the file, with its extension: report.md.')
      return { bytes: new TextEncoder().encode(file.text), name: file.name }
    }
    if (read === undefined) return yield* refuse('blocked-path', 'this host has no files to read by path', 'Send the content as text with a name.')
    const local = yield* read({ path: file.path ?? '', maxBytes })
    if (isSecretPath(local.real)) return yield* refuse('secret', 'the path leads to a file that holds credentials', secretHint)

    return { bytes: local.bytes, name: file.name ?? local.name }
  })
  if (loaded.bytes.length > maxBytes)
    return yield* refuse(
      'too-large',
      `the file is ${loaded.bytes.length} bytes, over the ${maxBytes}-byte limit`,
      'Deliver a smaller file, or raise plugins.builtin.artifacts.config.maxBytes.',
    )
  const mediaType = sniffMediaType({ bytes: loaded.bytes, name: loaded.name })
  const found = isTextual(mediaType) ? credentialKindsIn(new TextDecoder().decode(loaded.bytes.subarray(0, scannedBytes))) : []
  if (found.length > 0) return yield* refuse('secret', `it contains what looks like a credential (${found.join(', ')})`, secretHint)

  return { bytes: loaded.bytes, name: loaded.name, mediaType, note: file.note ?? null, source: file.path ?? null }
})

/** Every file of one call, or one refusal that names each file it could not take and why. */
export const readDelivery = Effect.fn('deliver read all')(function* <R>(options: {
  readonly files: ReadonlyArray<DeliverInputFile>
  /** The limit of one file, and of the call: the files are in memory together. */
  readonly maxBytes: number
  readonly read: ReadLocal<R> | undefined
}): Effect.fn.Return<ReadonlyArray<ReadyFile>, ArtifactRejected, R> {
  const ready: Array<ReadyFile> = []
  const refused: Array<{ readonly label: string; readonly error: ArtifactRejected }> = []
  let total = 0
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one file at a time, so a call past the total stops before it reads the rest into memory
  for (const [index, file] of options.files.entries()) {
    const read = yield* readOne({ file, maxBytes: options.maxBytes, read: options.read }).pipe(Effect.result)
    if (Result.isFailure(read)) {
      refused.push({ label: file.path ?? file.name ?? `file ${index + 1}`, error: read.failure })
      continue
    }
    total += read.success.bytes.length
    if (total > options.maxBytes)
      return yield* refuse(
        'too-large',
        `the files together are over the ${options.maxBytes}-byte limit; nothing was delivered`,
        'Deliver them in several calls, or raise plugins.builtin.artifacts.config.maxBytes.',
      )
    ready.push(read.success)
  }
  const first = refused[0]
  if (first === undefined) return ready
  return yield* refuse(
    first.error.reason,
    `nothing was delivered. ${refused.map(({ label, error }) => `${label}: ${error.message}`).join('; ')}`,
    [...new Set(refused.map(({ error }) => error.hint))].join(' '),
  )
})
