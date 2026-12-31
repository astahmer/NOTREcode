import { contribute } from '@notrecode/kernel/contribution'
import { minIdPrefix, resolveIdPrefix } from '@notrecode/kernel/id-prefix'
import { CurrentInvocation, localParticipant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { invoke, Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { raiseNotice } from '@notrecode/kernel/notices'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { runsFork, runsPrune, runsStorage } from '@notrecode/runs/contracts'
import { messagesList, type Thread, threadsGet, threadsList, threadsDelete } from '@notrecode/threads/contracts'
import { migrate } from '@notrecode/storage'
import { allowListOf, checkUrl } from '@notrecode/web-tools/address-guard'
import { guardedLookup, type NodeLookup } from '@notrecode/web-tools/pinned-lookup'
import { Clock, Context, Effect, FileSystem, identity, Layer, Option, Path, Redacted, Result, Schema } from 'effect'
import { Digest, Mac, SecureRandom } from 'effect/crypto'
import { Base64 } from 'effect/encoding'
import { FetchHttpClient, HttpClient } from 'effect/http'
import { Dns, NetAddress } from 'effect/net'
import { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { ArtifactStore, blobMigrations, type BlobStoreFailure, filesystemArtifactStore, sqliteArtifactStore } from './blob-store.ts'
import { catalogMigrations, makeCatalog } from './catalog.ts'
import {
  type Artifact,
  ArtifactHandleInvalid,
  ArtifactIdInvalid,
  ArtifactNamedUnread,
  ArtifactNotFound,
  ArtifactRejected,
  artifactsCopyNamed,
  artifactsDeliver,
  artifactsGet,
  artifactsList,
  artifactsMaterialize,
  artifactsMedia,
  artifactsOpen,
  artifactsPrune,
  artifactsPut,
  artifactsPutPart,
  artifactsRelease,
  artifactsHold,
  ArtifactUnderReview,
  openReviewPrefix,
  artifactsRemove,
  artifactsReveal,
  ArtifactRevealRefused,
  ArtifactStorageFailure,
  type ArtifactPutInput,
  type DeliveredFile,
  type DeliverInputFile,
  type MediaInput,
  type MediaItem,
  artifactIdOf,
  artifactUri,
  operations,
  artifactsPageErrorsGet,
  artifactsPageErrorsReport,
  artifactsPageErrorsTell,
} from './contracts.ts'
import { readDelivery } from './deliver.ts'
import { makeHandles } from './handles.ts'
import { imageSizeOf } from '@notrecode/runtime-contracts/image-size'
import { makeThumbnails, previewCopy, thumbnailCopy } from './thumbnails.ts'
import { storeLossNotice } from './store-loss.ts'
import { Pictures } from '@notrecode/leftovers/pictures'
import { type MediaDraft, MediaIndex } from './media.ts'
import { makeMediaReads } from './media-reads.ts'
import { artifactLeftovers, CleanupArtifact } from './leftovers.ts'
import { ArtifactLocalSource, makeLocalSource, makeUploads } from './local-source.ts'
import { maxResolvedBytes, modelsAttachments } from './model-attachments.ts'
import { artifactPages } from './pages.ts'
import { ArtifactsOptions, resolveOptions, type S3Options, s3TargetOf } from './options.ts'
import { Reveal } from '@notrecode/host/reveal'
import { FsFailure, fsGlob, fsList, fsReadImage } from '@notrecode/tools-core/contracts'
import { s3ArtifactStore } from './s3-store.ts'
import { isTextual, sniffMediaType } from './sniff.ts'
import type { Loaded } from './download.ts'
import { loadSource } from './sources.ts'
import { makeUploadParts } from './upload-parts.ts'
import { namedMedia } from './message-media.ts'
import { threadsAttachments } from './thread-attachments.ts'
import {
  allMediaCommand,
  deliverablesPanel,
  fileCardSlot,
  deliverToolView,
  filePreviewCommand,
  filePreviewPanel,
  mediaCommand,
  mediaMenuItem,
  mediaPanel,
  renderCardSlot,
  tableBlocks,
} from './ui-metadata.ts'

/**
 * The Deliverables panel's kind, as data (`src/ui-metadata.ts`): the page lists it in `ui.contributions`, so the palette
 * opens it and the layout keeps its tab, while the panel's code loads only when it first draws.
 */
const artifactsUi = contributeUi({
  plugin: 'artifacts',
  entries: [deliverablesPanel, mediaPanel, filePreviewPanel, mediaCommand, allMediaCommand, filePreviewCommand, mediaMenuItem, deliverToolView],
})

/** Resolves `secret:ALIAS` server-side; the runtime passes its Secrets service (`compute-hetzner`'s contract). */
type ResolveSecret = (ref: string) => Effect.Effect<Redacted.Redacted<string>, { readonly message: string }>

export interface ArtifactsPluginOptions extends ArtifactsOptions {
  /** Directory of the filesystem store. Given: `store` defaults to `filesystem`; omitted: to `sqlite`. */
  readonly root?: string | undefined
  /** What relative `path` sources resolve against: the project. Default: the process directory. */
  readonly baseDir?: string | undefined
  /** Mark the exposed operations with `exposeTools`. Needs the mcp plugin's `tools.exposed` in the generation. Default true. */
  readonly expose?: boolean | undefined
  /** The installation's own identity: the one caller whose `path` sources are read anywhere. Default `{ id: 'local', kind: 'human' }`. */
  readonly localParticipant?: Participant | undefined
  /**
   * The OS whose file manager `artifacts.reveal` opens (`darwin`, `win32`, `linux`…), from the runtime's `Host`: this
   * plugin also runs on workerd, where `@notrecode/host`'s Node adapter must not be bundled. Without it reveal is refused.
   */
  readonly platform?: string | undefined
  /** Name resolution for the URL address guard. Without DNS, non-allowlisted hostnames are refused. */
  readonly dns?: Layer.Layer<Dns.Dns> | undefined
  /**
   * Builds the HTTP client a URL source downloads through, dialing the address the guard approved instead of resolving
   * the name a second time. The Node runtime passes the `node:http` client with `guardedLookup`, built from this
   * plugin's own `allowHosts`; a host with no resolver leaves it out and keeps the guard-then-fetch order.
   */
  readonly pinnedHttp?: ((lookup: NodeLookup) => Layer.Layer<HttpClient.HttpClient>) | undefined
  /** Resolves the `store: 's3'` and `store: 'r2'` credential references. Given by the runtime's Secrets; those stores fail setup without it. */
  readonly resolveSecret?: ResolveSecret | undefined
}

const dayMillis = 86_400_000

const blobFailure = (error: BlobStoreFailure) =>
  new ArtifactStorageFailure({
    message: `the artifact bytes could not be ${error.operation === 'write' ? 'written' : error.operation === 'read' ? 'read' : 'deleted'}: ${error.message}`,
    hint: 'check that the artifact store (plugins.builtin.artifacts.config.store) is reachable and writable, then retry',
  })

const notFound = (id: string) =>
  new ArtifactNotFound({ id, hint: 'List what is stored with artifacts.list; a removed or pruned artifact has to be attached again.' })

/**
 * Where a bucket-backed installation writes its objects and the credentials it references, when setup cannot use it: the
 * block as one `notre config set` command, and each credential as a `secret:` reference whose value `notre secrets set`
 * stores. One template for both stores: the `r2` preset's account id stands where the `s3` endpoint does.
 */
const s3ConfigHint = (kind: 's3' | 'r2') => {
  const accessKeyId = `${kind.toUpperCase()}_ACCESS_KEY_ID`
  const secretAccessKey = `${kind.toUpperCase()}_SECRET_ACCESS_KEY`
  const block = JSON.stringify(
    kind === 'r2'
      ? { accountId: '<account id>', bucket: '<bucket>', accessKeyId: `secret:${accessKeyId}`, secretAccessKey: `secret:${secretAccessKey}` }
      : { endpoint: '<S3 endpoint>', bucket: '<bucket>', accessKeyId: `secret:${accessKeyId}`, secretAccessKey: `secret:${secretAccessKey}` },
  )
  return `Store the two credentials this bucket references (\`notre secrets set ${accessKeyId}\` and \`notre secrets set ${secretAccessKey}\`: each value is prompted for, never a flag), then write plugins.builtin.artifacts.config.${kind} with \`notre config set artifacts.${kind} '${block}'\`, then retry. A value can also come from NOTRECODE_SECRET_<ALIAS> in the server's environment. The filesystem store stays the default.`
}

const aliasOf = (ref: string) => (ref.startsWith('secret:') ? ref.slice('secret:'.length) : ref).toUpperCase()

/**
 * The bucket layer `store: 's3'` selects, and `store: 'r2'` selects through the preset (same layer, `region: 'auto'` and the
 * account's endpoint). Credentials come from `secret:` references resolved here; a missing setting or resolver fails setup
 * with the recovery path instead of falling back to another store.
 */
const s3LayerOf = Effect.fn('s 3 layer of')(function* (input: {
  readonly kind: 's3' | 'r2'
  readonly block: S3Options | undefined
  readonly resolveSecret: ResolveSecret | undefined
  readonly now: () => Date
}): Effect.fn.Return<Layer.Layer<ArtifactStore, never, HttpClient.HttpClient | Digest.Digest | Mac.Mac>, ArtifactStorageFailure> {
  const { kind, block } = input
  if (block === undefined)
    return yield* new ArtifactStorageFailure({
      message: `the artifact store is ${kind} but plugins.builtin.artifacts.config.${kind} is not set`,
      hint: s3ConfigHint(kind),
    })
  const resolveSecret = input.resolveSecret
  if (resolveSecret === undefined)
    return yield* new ArtifactStorageFailure({
      message: `the artifact store is ${kind} but nothing resolves ${block.accessKeyId} and ${block.secretAccessKey} to credentials`,
      hint: s3ConfigHint(kind),
    })
  const resolve = (ref: string) =>
    resolveSecret(ref).pipe(
      Effect.mapError(
        error =>
          new ArtifactStorageFailure({
            message: `${ref} does not resolve: ${error.message}`,
            hint: `Export the variable ${ref} names (NOTRECODE_SECRET_${aliasOf(ref)} unless the secrets mapping renames it) on the server, then retry.`,
          }),
      ),
    )
  const target = s3TargetOf(block, kind)
  if (target === undefined)
    return yield* new ArtifactStorageFailure({
      message:
        kind === 'r2'
          ? 'the artifact store is r2 but neither r2.endpoint nor r2.accountId says where the bucket is'
          : 'the artifact store is s3 but s3.endpoint does not say where the bucket is',
      hint: s3ConfigHint(kind),
    })
  const credentials = yield* Effect.all({ accessKeyId: resolve(block.accessKeyId), secretAccessKey: resolve(block.secretAccessKey) })

  return s3ArtifactStore({
    ...target,
    kind,
    credentials: Effect.succeed({ accessKeyId: Redacted.value(credentials.accessKeyId), secretAccessKey: Redacted.value(credentials.secretAccessKey) }),
    now: input.now,
  })
})

const exposures = exposeTools({
  name: 'artifacts',
  entries: [
    {
      _tag: 'Tool',
      operation: artifactsPut.id,
      title: 'Store a file',
      cli: { capabilities: [] },
      render: {
        _tag: 'Text',
        lines: ['{id}', { status: '{mediaType} · {size} bytes[[ · {name}]][[ · {pinned|yes:pinned}]][[ · expires {expiresAt|time}]]' }, '[[{notice}]]'],
      },
    },
    {
      _tag: 'Tool',
      operation: artifactsDeliver.id,
      title: 'Hand over files',
      cli: { capabilities: [] },
      render: {
        _tag: 'Table',
        rows: 'files',
        columns: [
          { label: 'ID', value: '{id|head:19}' },
          { label: 'NAME', value: '{name}' },
          { label: 'TYPE', value: '{mediaType}' },
          { label: 'SIZE', value: '{size}' },
        ],
        empty: 'no file was delivered',
      },
    },
    {
      _tag: 'Tool',
      operation: artifactsGet.id,
      title: 'Show a stored file',
      cli: { positional: ['id'], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [
          '{artifact.id}',
          { status: '{artifact.mediaType} · {artifact.size} bytes[[ · {artifact.name}]][[ · thread {artifact.thread}]]' },
          { status: 'read handle: {handle.path} (until {handle.expiresAt|time})' },
          '[[{text}]]',
          { status: '{truncated|yes:clipped: pass --offset to read on, or --max-chars for more}' },
          '[[{base64}]]',
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: artifactsList.id,
      title: 'Stored files',
      cli: { capabilities: [] },
      render: {
        _tag: 'Table',
        rows: 'artifacts',
        columns: [
          // A 19-character prefix is what `artifacts.get` and `--attach` accept back (`ArtifactAddress`), so the id stays
          // copyable while the type, size and age columns fit beside it.
          { label: 'ID', value: '{id|head:19}' },
          { label: 'TYPE', value: '{mediaType}' },
          { label: 'SIZE', value: '{size}' },
          { label: 'NAME', value: '{name|default:-}' },
          // `expires` labels the stamp: a bare ISO stamp in the last column reads as a name, not as a deadline. `map` rather
          // than `yes`/`no` because formats chain: `yes:pinned|no:expires` would feed the word back through `no`.
          { label: 'KEPT', value: '{pinned|map:true=pinned,false=expires}[[ {expiresAt|time}]]' },
        ],
        empty: 'no stored files yet; next: notre artifacts put --path <file>',
        // A count of nothing is not a line: the empty state above already said it. `map:0=,*=x|guard` prints nothing but
        // only counts as present for the `[[…]]` around it when there are rows, so the count is dropped for an empty page.
        after: [{ status: '[[{@count|map:0=,*=x|guard}{@count} file(s), {totalBytes} bytes in total]][[; more with --cursor {next}]]' }],
      },
    },
    {
      _tag: 'Tool',
      operation: artifactsMedia.id,
      title: 'Pictures and files of a thread',
      cli: { capabilities: [] },
      render: {
        _tag: 'Table',
        rows: 'items',
        columns: [
          { label: 'WHEN', value: '{at|time}' },
          { label: 'TURN', value: '{turn}' },
          { label: 'FROM', value: '{sender.id}' },
          { label: 'KIND', value: '{kind}' },
          { label: 'NAME', value: '{name}' },
          { label: 'THREAD', value: '{threadTitle}' },
        ],
        empty: 'no pictures or files in these threads yet; next: attach one with notre chat --attach <file>',
        after: [{ status: '[[more with --cursor {next}]]' }],
      },
    },
    {
      _tag: 'Tool',
      operation: artifactsRemove.id,
      destructive: true,
      title: 'Delete a stored file',
      cli: { positional: ['id'], capabilities: [] },
      render: { _tag: 'Text', lines: [{ status: 'removed {removed.id} ({removed.size} bytes)' }] },
    },
    {
      _tag: 'Tool',
      operation: artifactsPrune.id,
      destructive: true,
      title: 'Preview or delete expired files',
      cli: { capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [
          { each: 'preview', lines: ['{id}  {bytes} bytes[[  kept by {references|join:, }]]'] },
          { status: 'removed {removed} expired file(s), freed {freedBytes} bytes' },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: artifactsRelease.id,
      destructive: true,
      title: "Release a holder's files",
      cli: { capabilities: [] },
      render: { _tag: 'Text', lines: [{ status: 'released {holder}: removed {removed} file(s), freed {freedBytes} bytes' }] },
    },
    {
      _tag: 'Tool',
      operation: artifactsCopyNamed.id,
      title: 'Copy a picture a message names',
      cli: { capabilities: [] },
      render: { _tag: 'Text', lines: [{ status: 'stored {name} as {uri}' }] },
    },
    {
      _tag: 'Tool',
      operation: artifactsReveal.id,
      title: 'Show a stored file in Finder',
      cli: { positional: ['id'], capabilities: [] },
      render: { _tag: 'Text', lines: [{ status: 'shown {path}' }] },
    },
    { _tag: 'Internal', operation: artifactsPutPart.id, reason: 'one part of a file the web page uploads; other callers use artifacts.put with a path' },
    {
      _tag: 'Internal',
      operation: artifactsHold.id,
      reason: 'a plugin keeps files already stored while it shows them, as a visual review does; callers name a holder in artifacts.put',
    },
    { _tag: 'Internal', operation: artifactsOpen.id, reason: 'redeems a read handle for the HTTP route; callers use artifacts.get with include' },
    { _tag: 'Internal', operation: artifactsMaterialize.id, reason: 'materializes an upload into the thread workspace for shell and file tools' },
    {
      _tag: 'Internal',
      operation: artifactsPageErrorsReport.id,
      reason: 'the frame the server serves counts what the page in it reported; artifacts.pageErrors.get reads the count',
    },
    {
      _tag: 'Tool',
      operation: artifactsPageErrorsGet.id,
      title: 'Read what a page reported today',
      readOnly: true,
      render: {
        _tag: 'Table',
        rows: 'lines',
        columns: [
          { label: 'KIND', value: '{kind}' },
          { label: 'TIMES', value: '{count}' },
          { label: 'REPORT', value: '{text}' },
        ],
        empty: 'the page reported nothing today',
      },
    },
    {
      _tag: 'Tool',
      operation: artifactsPageErrorsTell.id,
      title: 'Tell the agent what a page reported',
      readOnly: false,
      render: { _tag: 'Text', lines: [{ status: 'posted {told} reports to the thread' }] },
    },
  ],
})

/**
 * Content-addressed artifacts: bytes in a pluggable `ArtifactStore` (filesystem, SQLite blobs, an S3 bucket or its R2
 * preset, or any layer a caller provides), metadata in SQLite. Also turns `messages.send` attachments into `AttachmentRef` parts and
 * resolves `artifact:` references in `models.invoke` requests, so images reach vision models and text is inlined.
 */
export const artifactsPlugin = (options: ArtifactsPluginOptions = {}) =>
  definePlugin({
    id: 'artifacts',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const config = yield* Schema.decodeUnknownEffect(ArtifactsOptions)(configOf(options))
      // `namedMedia` is read beside the decoded fields: the runtime decoded the whole block against `ArtifactsOptions`.
      const settings = resolveOptions(config, options.namedMedia)
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'artifacts', migrations: catalogMigrations })
      const entries = makeCatalog(sql)
      const mediaReads = yield* makeMediaReads(sql)
      const pages = yield* artifactPages(entries, { hearsPageErrors: settings.agentHearsPageErrors })
      const root = options.root
      const kind = config.store ?? (root === undefined ? 'sqlite' : 'filesystem')
      if (kind === 'sqlite') yield* migrate({ plugin: 'artifacts-blobs', migrations: blobMigrations })
      const provided = yield* Effect.serviceOption(ArtifactStore)
      const fs = yield* Effect.serviceOption(FileSystem.FileSystem)
      const path = yield* Effect.serviceOption(Path.Path)
      const providedSource = yield* Effect.serviceOption(ArtifactLocalSource)
      const localSource = Option.isSome(providedSource)
        ? providedSource.value
        : Option.isSome(fs) && Option.isSome(path)
          ? yield* makeLocalSource({ baseDir: options.baseDir, localParticipant: options.localParticipant, allowRemotePaths: settings.allowRemotePaths }).pipe(
              Effect.provideService(FileSystem.FileSystem, fs.value),
              Effect.provideService(Path.Path, path.value),
            )
          : undefined
      const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner)
      const providedHttp = yield* Effect.serviceOption(HttpClient.HttpClient)
      const http = Option.isSome(providedHttp) ? providedHttp.value : Context.get(yield* Layer.build(FetchHttpClient.layer), HttpClient.HttpClient)
      const crypto = yield* Layer.build(Layer.mergeAll(Digest.layerWebCrypto, Mac.layerWebCrypto).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)))
      const digest = Context.get(crypto, Digest.Digest)
      const mac = Context.get(crypto, Mac.Mac)
      const clock = yield* Clock.Clock
      const buildStore = Effect.fn('artifacts store')(function* () {
        if (kind === 'filesystem' && root !== undefined && (Option.isNone(fs) || Option.isNone(path)))
          return yield* new ArtifactStorageFailure({
            message: 'the filesystem artifact store requires filesystem and path services',
            hint: 'Provide filesystem and path services, or select the sqlite, s3 or r2 artifact store.',
          })
        const layer: Layer.Layer<ArtifactStore> =
          kind === 's3' || kind === 'r2'
            ? (yield* s3LayerOf({
                kind,
                block: kind === 'r2' ? options.r2 : options.s3,
                resolveSecret: options.resolveSecret,
                now: () => new Date(clock.currentTimeMillisUnsafe()),
              })).pipe(
                Layer.provide(Layer.mergeAll(Layer.succeed(HttpClient.HttpClient, http), Layer.succeed(Digest.Digest, digest), Layer.succeed(Mac.Mac, mac))),
              )
            : kind === 'filesystem' && root !== undefined && Option.isSome(fs) && Option.isSome(path)
              ? filesystemArtifactStore({ root }).pipe(
                  Layer.provide(Layer.mergeAll(Layer.succeed(FileSystem.FileSystem, fs.value), Layer.succeed(Path.Path, path.value))),
                )
              : sqliteArtifactStore.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)))

        return Context.get(yield* Layer.build(layer), ArtifactStore)
      })
      const store = Option.isSome(provided) ? provided.value : yield* buildStore()
      const keyBytes = yield* entries.handleKey(yield* Context.get(crypto, SecureRandom.SecureRandom).randomBytes(32))
      const handles = makeHandles({ key: yield* Effect.orDie(Mac.key(Mac.hmacSha256, keyBytes)), mac })
      const dns = options.dns === undefined ? yield* Effect.serviceOption(Dns.Dns) : Option.some(Context.get(yield* Layer.build(options.dns), Dns.Dns))
      const allow = allowListOf(settings.allowHosts)
      // The URL download dials what the guard approved: the pin resolves through the same `Dns` instance the guard used
      // and answers with a checked address, so a rebinding name cannot hand the socket an address nobody validated. The
      // store keeps the generation's own client; only the guarded download changes.
      const sourceHttp =
        options.pinnedHttp !== undefined && Option.isSome(dns)
          ? Context.get(yield* Layer.build(options.pinnedHttp(guardedLookup({ allow, dns: dns.value }))), HttpClient.HttpClient)
          : http
      const guardUrl = (url: URL) =>
        !settings.allowPrivateUrls &&
        Option.isNone(dns) &&
        !allow.hosts.has(url.hostname.toLowerCase()) &&
        Result.isFailure(NetAddress.ipFromString(url.hostname.replace(/^\[|\]$/g, '')))
          ? Effect.fail(
              new ArtifactRejected({
                reason: 'blocked-url',
                message: `refused to fetch ${url.href}: DNS validation is unavailable`,
                hint: 'Provide DNS validation, explicitly allow this network name, or send the file as base64 or text.',
              }),
            )
          : settings.allowPrivateUrls
            ? Effect.void
            : checkUrl({ url, allow }).pipe(
                Option.isSome(dns) ? Effect.provideService(Dns.Dns, dns.value) : identity,
                Effect.flatMap(verdict =>
                  verdict._tag === 'Allowed'
                    ? Effect.void
                    : Effect.fail(
                        new ArtifactRejected({
                          reason: 'blocked-url',
                          message: `refused to fetch ${url.href}: ${verdict.reason}`,
                          hint: `Download the file yourself and attach it by path, or add "${url.hostname}" (or its CIDR range) to plugins.builtin.artifacts.config.allowHosts.`,
                        }),
                      ),
                ),
              )
      const readBytes = (artifact: Artifact) =>
        store.read(artifact.id).pipe(
          Effect.mapError(blobFailure),
          Effect.flatMap(found =>
            Option.isSome(found)
              ? Effect.succeed(found.value)
              : Effect.fail(
                  new ArtifactStorageFailure({
                    message: `the bytes of ${artifact.id} are missing from the ${store.kind} store`,
                    hint: 'The file was deleted outside notrecode: remove the entry with artifacts.remove and attach the file again.',
                  }),
                ),
          ),
          // Stored by content digest, so every byte served, exported or handed to a peer is checked against its id.
          Effect.flatMap(bytes => Effect.map(digest.digestHex(Digest.sha256, bytes), hex => ({ bytes, actual: `sha256:${hex}` }))),
          Effect.flatMap(({ bytes, actual }) =>
            actual === artifact.id
              ? Effect.succeed(bytes)
              : Effect.fail(
                  new ArtifactStorageFailure({
                    message: `the bytes of ${artifact.id} no longer match their hash (they hash to ${actual})`,
                    hint: 'The blob was changed or corrupted where it is stored: remove the entry with artifacts.remove and attach the file again.',
                  }),
                ),
          ),
        )

      const thumbnails = makeThumbnails(thumbnailCopy)
      const previews = makeThumbnails(previewCopy)

      const lookup = (id: string) => Effect.flatMap(entries.get(id), found => (found === undefined ? Effect.fail(notFound(id)) : Effect.succeed(found)))

      /** The artifact a copied id names: the full id, or any unique prefix of at least `minIdPrefix` characters. */
      const resolveId = (raw: string) =>
        Effect.gen(function* () {
          const resolution = yield* resolveIdPrefix({ raw, candidates: entries.matching })
          if (resolution._tag === 'TooShort')
            return yield* new ArtifactIdInvalid({
              id: resolution.prefix,
              reason: 'too-short',
              matches: [],
              message: `artifact id ${resolution.prefix} is too short to name one artifact`,
              hint: `Pass at least the first ${minIdPrefix} characters \`notre artifacts list\` prints, or the full id.`,
            })
          if (resolution._tag === 'Ambiguous')
            return yield* new ArtifactIdInvalid({
              id: resolution.prefix,
              reason: 'ambiguous',
              matches: resolution.candidates,
              message: `artifact id ${resolution.prefix} matches ${resolution.candidates.length} artifacts`,
              hint: `Pass a longer prefix or the full id: ${resolution.candidates.join(', ')}.`,
            })
          if (resolution._tag === 'None') return yield* Effect.fail(notFound(resolution.prefix))

          return resolution.id
        })

      const prune = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const expired = yield* entries.expired(now)
        let freedBytes = 0
        let removed = 0
        for (const artifact of expired) {
          if (!(yield* entries.removeUnheld(artifact.id, now))) continue
          removed += 1
          yield* store.remove(artifact.id).pipe(Effect.mapError(blobFailure))
          freedBytes += artifact.size
        }

        yield* mediaReads.dropUnused

        return { removed, freedBytes }
      }).pipe(Effect.withSpan('artifacts prune'))

      yield* prune.pipe(Effect.catchCause(cause => Effect.logWarning('artifacts: pruning expired artifacts at start failed; run artifacts.prune', cause)))
      if (store.kind === 'filesystem' && root !== undefined && Option.isSome(fs) && Option.isSome(path)) {
        const lost = yield* entries.ids().pipe(
          Effect.flatMap(ids => storeLossNotice({ root, ids })),
          Effect.provideService(FileSystem.FileSystem, fs.value),
          Effect.provideService(Path.Path, path.value),
          Effect.catchCause(cause => Effect.as(Effect.logWarning('artifacts: checking the store against the catalog at start failed', cause), undefined)),
        )
        if (lost !== undefined) yield* raiseNotice(lost)
      }

      /** Drops a holder and deletes what it alone kept: unpinned artifacts whose own expiry has passed, never a file a person may still want to look at. */
      const release = (holder: string) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          let removed = 0
          let freedBytes = 0
          for (const id of yield* entries.release(holder)) {
            const artifact = yield* entries.get(id)
            if (artifact === undefined || artifact.pinned || Pictures.isKept(artifact) || artifact.expiresAt === null || artifact.expiresAt > now) continue
            yield* entries.remove(id)
            yield* store.remove(id).pipe(Effect.mapError(blobFailure))
            removed += 1
            freedBytes += artifact.size
          }

          return { removed, freedBytes }
        }).pipe(Effect.withSpan('artifacts release', { attributes: { holder } }))

      /** Bytes in hand, kept: content-addressed, held, pinned or given a lifetime, bounded by the store's total. */
      const keep = Effect.fn('artifacts keep')(function* (loaded: Loaded, input: Pick<ArtifactPutInput, 'thread' | 'pinned' | 'holder' | 'ttlSeconds'>) {
        const id = `sha256:${yield* digest.digestHex(Digest.sha256, loaded.bytes)}`
        const now = yield* Clock.currentTimeMillis
        const pinned = input.pinned === true
        // A held artifact has no lifetime of its own unless asked for one: its holders keep it.
        const ownLifetime = input.ttlSeconds === undefined ? (input.holder === undefined ? settings.retentionDays * dayMillis : 0) : input.ttlSeconds * 1000
        const expiresAt = pinned ? null : now + ownLifetime
        // Held before the entry exists, so a prune in between never sees it unheld.
        if (input.holder !== undefined) yield* entries.hold(id, input.holder)
        yield* Effect.annotateCurrentSpan({ 'artifact.id': id, 'artifact.size': loaded.bytes.length })
        const existing = yield* entries.get(id)
        if (existing !== undefined) {
          yield* entries.refresh({ id, pinned, expiresAt })
          // The bytes may have been lost outside notrecode; writing again is idempotent.
          yield* store.write(id, loaded.bytes).pipe(Effect.mapError(blobFailure))
          return (yield* entries.get(id)) ?? existing
        }
        const total = yield* entries.totalBytes()
        if (total + loaded.bytes.length > settings.maxTotalBytes)
          return yield* new ArtifactRejected({
            reason: 'store-full',
            message: `storing ${loaded.bytes.length} bytes would exceed the ${settings.maxTotalBytes}-byte total (${total} used)`,
            hint: 'Run artifacts.prune, remove artifacts you no longer need (artifacts.list), or raise plugins.builtin.artifacts.config.maxTotalBytes.',
          })
        const invocation = yield* CurrentInvocation
        const artifact: Artifact = {
          id,
          uri: artifactUri(id),
          mediaType: sniffMediaType({ bytes: loaded.bytes, declared: loaded.declared, name: loaded.name }),
          size: loaded.bytes.length,
          name: loaded.name ?? null,
          createdAt: now,
          createdBy: { id: invocation.participant.id, kind: invocation.participant.kind },
          thread: input.thread ?? null,
          pinned,
          expiresAt,
        }
        // Bytes first: a crash between the two leaves an orphan blob (rewritten by the next put), never an entry without bytes.
        yield* store.write(id, loaded.bytes).pipe(Effect.mapError(blobFailure))
        yield* entries.insert(artifact)
        // Another put of the same bytes may have inserted first: its row stays, with this put's pin or later expiry.
        yield* entries.refresh({ id, pinned, expiresAt })

        return (yield* entries.get(id)) ?? artifact
      })

      const parts = makeUploadParts({ maxBytes: settings.maxBytes })
      yield* Effect.forkScoped(parts.sweep)
      const uploader = Effect.map(CurrentInvocation, ({ participant }) => `${participant.kind}:${participant.id}`)

      const put = Effect.fn('artifacts put')(function* (input: ArtifactPutInput) {
        const owner = yield* uploader
        const loaded = yield* loadSource({
          input,
          maxBytes: settings.maxBytes,
          localSource,
          takeUpload: upload => parts.take({ owner, upload }),
          guardUrl,
          http: sourceHttp,
          maxRedirects: settings.maxRedirects,
          fetchTimeoutSeconds: settings.fetchTimeoutSeconds,
        })
        return yield* keep(loaded, input)
      })

      /** Every file is read and checked before the first is stored; what is stored is pinned, so an old card still downloads. */
      const deliver = Effect.fn('artifacts deliver')(function* (input: { readonly files: ReadonlyArray<DeliverInputFile>; readonly thread?: string }) {
        const files = yield* readDelivery({ files: input.files, maxBytes: settings.maxBytes, read: localSource?.read })
        const bytes = files.reduce((sum, file) => sum + file.bytes.length, 0)
        yield* Effect.annotateCurrentSpan({ 'deliver.files': files.length, 'deliver.bytes': bytes })
        const used = yield* entries.totalBytes()
        if (used + bytes > settings.maxTotalBytes)
          return yield* new ArtifactRejected({
            reason: 'store-full',
            message: `storing ${bytes} bytes would exceed the ${settings.maxTotalBytes}-byte total (${used} used); nothing was delivered`,
            hint: 'Run artifacts.prune, remove artifacts you no longer need (artifacts.list), or raise plugins.builtin.artifacts.config.maxTotalBytes.',
          })
        const thread = input.thread ?? (yield* CurrentInvocation).scope.thread
        const delivered = yield* Effect.forEach(files, file =>
          Effect.map(
            keep({ bytes: file.bytes, name: file.name, declared: file.mediaType }, { pinned: true, ...(thread === undefined ? {} : { thread }) }),
            (artifact): DeliveredFile => ({
              id: artifact.id,
              uri: artifact.uri,
              name: file.name,
              mediaType: file.mediaType,
              size: file.bytes.length,
              note: file.note,
              source: file.source,
            }),
          ),
        )

        return { files: delivered }
      })

      // The pictures an agent's message names, copied as it is posted: they need a filesystem to read them from.
      const named = settings.namedMedia
      const namedCopies =
        named.enabled && Option.isSome(fs) && Option.isSome(path)
          ? yield* namedMedia({
              maxBytes: named.maxBytes,
              maxPerMessage: named.maxPerMessage,
              extraRoots: named.extraRoots,
              anyFolder: named.anyFolder,
              store: copy => keep({ bytes: copy.bytes, name: copy.name, declared: copy.mediaType }, { thread: copy.thread, pinned: true }),
            }).pipe(Effect.provideService(FileSystem.FileSystem, fs.value), Effect.provideService(Path.Path, path.value))
          : undefined
      const copiesNamedMedia = namedCopies === undefined ? [] : [namedCopies.prepare]

      const uploads =
        Option.isSome(fs) && Option.isSome(path)
          ? yield* makeUploads.pipe(Effect.provideService(FileSystem.FileSystem, fs.value), Effect.provideService(Path.Path, path.value))
          : undefined
      const materializeUpload =
        uploads === undefined
          ? undefined
          : (artifact: Artifact) =>
              readBytes(artifact).pipe(
                Effect.flatMap(bytes => uploads.materialize({ artifact, name: artifact.name, bytes })),
                Effect.map(result => result.path),
                Effect.orElseSucceed(() => undefined),
              )

      /**
       * A handle's expiry, on a grid of half its lifetime: every read inside one half gets the same token, so the Media
       * panel's 15 s refresh draws the same `src` and the browser keeps the picture it has (owner 2026-12-17: thumbnails
       * flickered on every refresh, each read minting a new URL). A handle still lives between half and all of its TTL.
       */
      const expiryOf = (now: number) => {
        const half = (settings.handleTtlSeconds * 1000) / 2
        return (Math.floor(now / half) + 2) * half
      }

      const handleFor = (artifact: Artifact) =>
        Effect.gen(function* () {
          const expiresAt = expiryOf(yield* Clock.currentTimeMillis)
          const token = yield* handles.issue(artifact.id, expiresAt)

          return { token, path: `/artifacts/${encodeURIComponent(artifact.id)}?token=${encodeURIComponent(token)}`, expiresAt }
        })

      /** Pixel sizes by artifact id: the bytes behind an id never change, so each header is read once per process. */
      const sizes = new Map<string, { readonly width: number; readonly height: number } | null>()
      const sizeOf = (artifact: Artifact) =>
        Effect.gen(function* () {
          const known = sizes.get(artifact.id)
          if (known !== undefined) return known
          const bytes = yield* readBytes(artifact).pipe(Effect.option)

          const size = Option.isSome(bytes) ? (imageSizeOf(bytes.value) ?? null) : null
          sizes.set(artifact.id, size)
          return size
        })

      const startedAt = yield* Clock.currentTimeMillis

      /**
       * What a thread's messages hold, as the caller may read them, going on from where they were read to before. What was
       * kept is only used while it would be found the same way: by this finder, in the thread made then, past the same
       * plugins on `messages.list`. An agent's pages are redacted by settings no name shows, so what is kept for one lasts
       * until the server restarts.
       */
      const mediaFoundIn = (thread: Thread, size: number, before?: number) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const { participant } = yield* CurrentInvocation
          const plan = yield* Effect.option(kernel.explain(messagesList, undefined, { thread: thread.id }))
          const passed = Option.match(plan, { onNone: () => [], onSome: ({ impl, steps }) => [impl.winner, ...steps.map(step => step.contribution)] })

          return yield* mediaReads.read({
            thread,
            reader: JSON.stringify(participant),
            mark: JSON.stringify([MediaIndex.finderVersion, thread.createdAt, participant.kind === 'human' ? 0 : startedAt, ...passed]),
            page: input => invoke(messagesList, input),
            size,
            before,
          })
        })

      /**
       * Workspace matches for the image patterns a thread's messages name, keyed by the pattern as written: a brace or
       * glob is expanded in that thread's workspace (`fs.glob`, so .gitignore and the resolver apply) and dropped when
       * nothing can expand it. A message's `*.png` never becomes a card titled `*.png`.
       */
      const expansionsOf = (thread: string, patterns: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          if (patterns.length === 0) return new Map<string, ReadonlyArray<string>>()
          const invocation = yield* CurrentInvocation
          const inThread = { ...invocation, scope: { ...invocation.scope, thread } }
          const matched = yield* Effect.forEach(
            patterns,
            pattern =>
              invoke(fsGlob, { pattern, limit: mediaPatternLimit }).pipe(
                withInvocation(inThread),
                Effect.map(result => [pattern, result.paths] as const),
                // No file tools here (a worker, a page-only host): the pattern drops instead of drawing a card it cannot read.
                Effect.orElseSucceed((): readonly [string, ReadonlyArray<string>] => [pattern, []]),
              ),
            { concurrency: 4 },
          )

          return new Map(matched)
        })

      const decodePositions = Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.Int.check(Schema.isGreaterThan(0)), Schema.String]))),
      )

      /**
       * A draft with its pixel size and a handle a page may fetch: stored files only; an http(s) image is its own URL. A
       * stored file whose entry a clean-up removed, or whose bytes are gone from the store, is none: its handle could only
       * draw a broken picture.
       */
      const filled = (draft: MediaDraft) =>
        Effect.gen(function* () {
          const id = artifactIdOf(draft.uri)
          if (id === undefined) return Option.some<MediaItem>({ ...draft, width: null, height: null, src: /^https?:\/\//iu.test(draft.uri) ? draft.uri : null })
          const artifact = yield* entries.get(id)
          if (artifact === undefined || !(yield* store.has(artifact.id).pipe(Effect.mapError(blobFailure)))) return Option.none<MediaItem>()
          const size = draft.kind === 'image' || draft.kind === 'screenshot' ? yield* sizeOf(artifact) : null

          return Option.some<MediaItem>({ ...draft, width: size?.width ?? null, height: size?.height ?? null, src: (yield* handleFor(artifact)).path })
        })

      const decodeFolders = Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Array(Schema.Struct({ path: Schema.String, offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }))),
      )
      const media = Effect.fn('artifacts media')(function* (input: MediaInput) {
        if (input.folder) {
          const denied = new ArtifactStorageFailure({ message: 'Cannot read this folder.', hint: 'Check thread and folder access and reopen Media.' })
          if (!input.thread) return yield* denied
          const thread = input.thread
          yield* invoke(threadsGet, { thread })
          const pending =
            input.cursor === undefined ? [{ path: '.tmp', offset: 0 }] : [...(yield* decodeFolders(input.cursor).pipe(Effect.mapError(() => denied)))]
          const folderPaths: string[] = []
          const limit = input.limit ?? 50
          for (let reads = 0; reads < 32 && pending.length > 0 && folderPaths.length < limit; reads++) {
            const dir = pending.shift()
            if (!dir || !/^\.tmp(?:\/[^/]+)*$/u.test(dir.path) || dir.path.split('/').includes('..')) return yield* denied
            const page = yield* invoke(fsList, { ...dir, thread }).pipe(
              // No .tmp yet, or a folder deleted between two pages, holds nothing: only a refused or failed read is an error.
              Effect.catchTag('FileNotFound', () => Effect.succeed({ entries: [], total: 0 })),
              Effect.mapError(() => denied),
            )
            let offset = dir.offset
            for (const entry of page.entries) {
              const path = dir.path + '/' + entry.name
              offset++
              if (entry.kind === 'directory' && entry.name !== 'node_modules') pending.push({ path, offset: 0 })
              if (entry.kind === 'file' && /\.(?:png|jpe?g|webp|gif|avif|heic|tiff|bmp|mp4|webm|mov|svg|html?)$/iu.test(entry.name)) folderPaths.push(path)
              if (folderPaths.length === limit) break
            }
            if (offset < page.total) pending.unshift({ path: dir.path, offset })
          }
          return { folderPaths, items: [], next: pending.length === 0 ? null : JSON.stringify(pending), threads: 1 }
        }
        const threads: ReadonlyArray<Thread> =
          input.thread === undefined ? (yield* invoke(threadsList, { limit: mediaThreads })).threads : [yield* invoke(threadsGet, { thread: input.thread })]
        const positions = input.cursor
          ? yield* decodePositions(input.cursor).pipe(
              Effect.mapError(() => new ArtifactStorageFailure({ message: 'This page could not be found.', hint: 'Open Media again.' })),
            )
          : undefined
        const limit = input.limit ?? 500
        const size = Math.min(500, Math.max(50, limit))
        const perThread = yield* Effect.forEach(
          threads,
          thread => {
            const position = positions?.find(row => row[0] === thread.id)
            const empty = { thread: thread.id, drafts: [], next: null }
            if (positions && !position) return Effect.succeed(empty)
            const read = Effect.gen(function* () {
              const { found, next } = yield* mediaFoundIn(thread, size, position?.[1])
              const expand = yield* expansionsOf(thread.id, MediaIndex.patternsOf(found))
              const all = MediaIndex.threadMedia({ thread, found, expand }).filter(MediaIndex.keep(input))
              const skip = position?.[2]
                ? Math.max(
                    0,
                    all.findIndex(item => item.id === position[2]),
                  )
                : 0

              return { thread: thread.id, drafts: all.slice(skip), next }
            })
            // Across threads, a thread the caller may not read contributes nothing.
            return input.thread === undefined ? read.pipe(Effect.orElseSucceed(() => empty)) : read
          },
          { concurrency: 4 },
        )
        const items = MediaIndex.newestFirst(perThread.flatMap(each => each.drafts)).slice(0, limit)
        const sent = new Set(items.map(item => item.id))
        // Resume at the first unsent item, including inside one message. New arrivals cannot move this boundary.
        const more: Array<readonly [string, number, string]> = []
        for (const each of perThread) {
          const left = each.drafts.find(item => !sent.has(item.id))
          if (left) more.push([each.thread, left.seq + 1, left.id])
          else if (each.next !== null) more.push([each.thread, each.next, ''])
        }
        yield* Effect.annotateCurrentSpan({ 'media.threads': threads.length, 'media.items': items.length })

        return {
          items: (yield* Effect.forEach(items, filled)).flatMap(Option.toArray),
          next: more.length ? JSON.stringify(more) : null,
          threads: threads.length,
        }
      })

      const cards = options.cards === false ? [] : [contributeUi({ plugin: 'artifacts', entries: [renderCardSlot, fileCardSlot] })]
      const codeTables = options.codeTables === false ? [] : [contributeUi({ plugin: 'artifacts', entries: tableBlocks })]

      return [
        ...cards,
        ...codeTables,
        artifactsUi,
        contribute(artifactsPut).impl({ name: 'store', strength: 'default', run: put }),
        ...pages,
        contribute(artifactsDeliver).impl({ name: 'store', strength: 'default', run: deliver }),
        contribute(artifactsPutPart).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              return { upload: input.upload, received: yield* parts.append({ ...input, owner: yield* uploader }) }
            }),
        }),
        contribute(artifactsGet).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const artifact = yield* lookup(yield* resolveId(input.id))
              const handle = yield* handleFor(artifact)
              const include = input.include ?? 'none'
              if (include === 'none') return { artifact, handle, text: null, truncated: false, base64: null, thumbnail: null }
              if (include === 'thumbnail') {
                const small = yield* thumbnails.of({ artifact, read: readBytes(artifact) })
                return { artifact, handle, text: null, truncated: false, base64: Base64.encode(small.bytes), thumbnail: small.facts }
              }
              const bytes = yield* readBytes(artifact)
              if (include === 'base64') return { artifact, handle, text: null, truncated: false, base64: Base64.encode(bytes), thumbnail: null }

              const text = isTextual(artifact.mediaType) ? new TextDecoder().decode(bytes) : null
              const max = input.maxChars ?? settings.maxInlineTextChars
              const offset = input.offset ?? 0
              return {
                artifact,
                handle,
                text: text === null ? null : text.slice(offset, offset + max),
                truncated: text !== null && text.length > offset + max,
                base64: null,
                thumbnail: null,
              }
            }),
        }),
        contribute(artifactsMaterialize).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const artifact = yield* lookup(input.artifactId)
              if (uploads === undefined)
                return yield* new FsFailure({
                  path: '.notrecode/uploads',
                  message: 'this installation has no filesystem to write an upload into its thread workspace',
                  hint: 'Run artifacts on a machine with a filesystem workspace (the CLI or a server booted in the project).',
                })
              const bytes = yield* readBytes(artifact)

              return yield* uploads.materialize({ artifact, name: input.name ?? artifact.name, bytes })
            }),
        }),
        contribute(artifactsList).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const limit = input.limit ?? 50
              const separator = input.cursor?.indexOf(':') ?? -1
              const after =
                input.cursor === undefined || separator < 0
                  ? undefined
                  : { createdAt: Number(input.cursor.slice(0, separator)), id: input.cursor.slice(separator + 1) }
              const rows = yield* entries.page({
                thread: input.thread,
                // A thread's list also holds the files its messages carry or name, though the catalog row kept no thread.
                threadIds:
                  input.thread === undefined || input.storedOnly === true
                    ? []
                    : yield* Effect.gen(function* () {
                        const thread = yield* invoke(threadsGet, { thread: input.thread ?? '' })
                        // Without the image patterns the messages name: they match workspace paths, never a stored file.
                        const drafts = MediaIndex.threadMedia({ thread, found: (yield* mediaFoundIn(thread, 500)).found })

                        return [
                          ...new Set(
                            drafts.flatMap(draft => {
                              const id = artifactIdOf(draft.uri)
                              return id === undefined ? [] : [id]
                            }),
                          ),
                        ].slice(0, 500)
                      }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])),
                kind: input.kind,
                query: input.query,
                limit: limit + 1,
                after: after !== undefined && Number.isFinite(after.createdAt) ? after : undefined,
              })

              const artifacts = rows.slice(0, limit)
              const last = artifacts.at(-1)
              return { artifacts, next: rows.length > limit && last ? `${last.createdAt}:${last.id}` : null, totalBytes: yield* entries.totalBytes() }
            }),
        }),
        contribute(artifactsRemove).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const artifact = yield* lookup(yield* resolveId(input.id))
              const reviews = yield* entries.holdersOf(artifact.id, openReviewPrefix)
              const [review] = reviews
              if (review !== undefined)
                return yield* new ArtifactUnderReview({
                  id: artifact.id,
                  reviews,
                  message: `visual review ${review} still waits for an answer and shows ${artifact.name ?? artifact.id}, so it was not deleted`,
                  hint: `Read it with \`notre questions get ${review}\`; once a person answers it, the file can be deleted.`,
                })
              const cleanup = yield* CleanupArtifact
              if (cleanup === null) yield* entries.remove(artifact.id)
              else if (cleanup !== artifact.id || !(yield* entries.removeUnheld(artifact.id, null)))
                return yield* new ArtifactStorageFailure({
                  message: 'This file changed or is now held. It was kept.',
                  hint: 'Refresh Leftovers to see which files can still be removed.',
                })
              yield* store.remove(artifact.id).pipe(Effect.mapError(blobFailure))

              return { removed: artifact }
            }).pipe(Effect.withSpan('artifacts remove')),
        }),
        contribute(artifactsPrune).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            input.confirm === true
              ? prune
              : Effect.gen(function* () {
                  const expired = yield* entries.expired(yield* Clock.currentTimeMillis, true)
                  const preview = yield* Effect.forEach(expired, artifact =>
                    Effect.map(entries.holdersOf(artifact.id, ''), references => ({ id: artifact.id, bytes: artifact.size, references })),
                  )

                  return { removed: 0, freedBytes: 0, preview }
                }),
        }),
        contribute(artifactsReveal).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              // A window opens on the server's screen: only the person sitting at it may ask for one.
              const caller = (yield* CurrentInvocation).participant
              const local = options.localParticipant ?? localParticipant
              if (caller.id !== local.id || caller.kind !== local.kind)
                return yield* new ArtifactRevealRefused({
                  reason: 'remote-caller',
                  message: `${caller.kind} caller ${caller.id} is not this machine's owner, so no file manager opens for it`,
                  hint: 'Download the image instead; Show in Finder works from the web page or the CLI of the machine notrecode runs on.',
                })
              const artifact = yield* lookup(yield* resolveId(input.id))
              const file = yield* store.locate(artifact.id).pipe(Effect.mapError(blobFailure))
              if (Option.isNone(file))
                return yield* new ArtifactRevealRefused({
                  reason: 'no-local-file',
                  message: `the ${store.kind} artifact store keeps no file on this machine for ${artifact.id}`,
                  hint: 'Download the image instead, or switch to the filesystem store with `notre config set artifacts.store filesystem`.',
                })
              if (Option.isNone(spawner) || Option.isNone(path) || options.platform === undefined)
                return yield* new ArtifactRevealRefused({
                  reason: 'no-file-manager',
                  message: 'this machine runs no processes, so it cannot open a file manager',
                  hint: 'Download the image instead.',
                })
              yield* Reveal.run(spawner.value, Reveal.command({ platform: options.platform, file: file.value, folder: path.value.dirname(file.value) })).pipe(
                Effect.mapError(
                  refused =>
                    new ArtifactRevealRefused({
                      reason: 'no-file-manager',
                      message: refused.message,
                      hint: 'Download the image instead, or open the folder that artifacts.get names yourself.',
                    }),
                ),
              )

              return { id: artifact.id, path: file.value }
            }).pipe(Effect.withSpan('artifacts reveal')),
        }),
        contribute(artifactsCopyNamed).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            namedCopies === undefined
              ? Effect.fail(
                  new ArtifactNamedUnread({
                    message: 'this server copies no pictures a message names (artifacts.namedMedia is off, or it has no filesystem)',
                    hint: 'Enable it with `notre config set artifacts.namedMedia.enabled true`.',
                  }),
                )
              : namedCopies.copyNamed(input),
        }),
        contribute(artifactsRelease).impl({
          name: 'store',
          strength: 'default',
          run: input => Effect.map(release(input.holder), counts => ({ holder: input.holder, ...counts })),
        }),
        contribute(artifactsHold).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const found = yield* Effect.forEach(input.ids, raw => Effect.flatMap(resolveId(raw), lookup))
              const ids = [...new Set(found.map(artifact => artifact.id))]
              yield* Effect.forEach(ids, id => entries.hold(id, input.holder), { discard: true })

              return { holder: input.holder, ids }
            }).pipe(Effect.withSpan('artifacts hold', { attributes: { holder: input.holder } })),
        }),
        contribute(artifactsMedia).impl({ name: 'index', strength: 'default', run: media }),
        contribute(artifactsOpen).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const valid = yield* handles.verify(input.id, input.token, yield* Clock.currentTimeMillis)
              if (!valid)
                return yield* new ArtifactHandleInvalid({
                  hint: 'The read handle expired or is not for this artifact: call artifacts.get again for a fresh one.',
                })
              const artifact = yield* lookup(input.id)

              // A GIF may move, and a small still of it would not: it is sent whole.
              if (input.size === 'preview' && artifact.mediaType.startsWith('image/') && artifact.mediaType !== 'image/gif') {
                const small = yield* previews.of({ artifact, read: readBytes(artifact) })
                return { artifact, bytes: small.bytes, mediaType: small.facts.mediaType }
              }

              return { artifact, bytes: yield* readBytes(artifact), mediaType: artifact.mediaType }
            }),
        }),
        ...threadsAttachments({ put: input => invoke(artifactsPut, input) }).map(whenLoaded),
        ...copiesNamedMedia.map(whenLoaded),
        whenLoaded(
          contribute(threadsDelete).finalize({
            name: 'forget-media',
            map: output =>
              mediaReads.forget(output.purged).pipe(
                Effect.catch(error =>
                  Effect.logWarning(`artifacts: what was read of the deleted threads' media stays until artifacts.prune drops it (${error.message})`),
                ),
                Effect.as(output),
              ),
          }),
        ),
        // The file tools carry no image library: a page that asks for a preview of a workspace picture gets it from here.
        whenLoaded(
          contribute(fsReadImage).around({
            name: 'small-preview',
            wrap: next => input =>
              Effect.flatMap(next(input), image => {
                if (input.size !== 'preview' || image.mediaType === 'image/gif' || image.bytes <= previewCopy.asStoredBytes) return Effect.succeed(image)
                return Effect.fromResult(Base64.decode(image.base64)).pipe(
                  // Kept under the digest of the file, so a page opened again, or a stored copy of it, resizes nothing.
                  Effect.flatMap(bytes =>
                    Effect.flatMap(digest.digestHex(Digest.sha256, bytes), hex =>
                      previews.of({ artifact: { id: `sha256:${hex}`, mediaType: image.mediaType }, read: Effect.succeed(bytes) }),
                    ),
                  ),
                  Effect.map(small =>
                    small.facts.mediaType === 'image/webp'
                      ? { path: image.path, mediaType: 'image/webp' as const, bytes: small.bytes.byteLength, base64: Base64.encode(small.bytes) }
                      : image,
                  ),
                  // A picture this server cannot resize is drawn whole.
                  Effect.orElseSucceed(() => image),
                )
              }),
          }),
        ),
        // Run records hold their prompt texts: a pruned run releases them, a forked run holds its source's too.
        whenLoaded(
          contribute(runsPrune).around({
            name: 'release-run-holds',
            wrap: next => input =>
              Effect.tap(next(input), output =>
                Effect.forEach(output.pruned, runId => release(`run:${runId}`), { discard: true }).pipe(
                  Effect.catchCause(cause => Effect.logWarning('artifacts: releasing the prompt texts of pruned runs failed; artifacts.prune retries', cause)),
                ),
              ),
          }),
        ),
        whenLoaded(
          contribute(runsStorage).around({
            name: 'held-by-runs',
            wrap: next => input =>
              Effect.flatMap(next(input), storage =>
                entries.heldBy('run:').pipe(
                  Effect.map(held => ({ runs: storage.runs, settled: storage.settled, heldArtifacts: held.artifacts, heldBytes: held.bytes })),
                  Effect.catchCause(cause =>
                    Effect.as(Effect.logWarning('artifacts: measuring what run records hold failed; runs.storage reports 0 bytes', cause), storage),
                  ),
                ),
              ),
          }),
        ),
        whenLoaded(
          contribute(runsFork).around({
            name: 'hold-for-fork',
            wrap: next => input =>
              Effect.tap(next(input), output =>
                entries
                  .copyHolder(`run:${output.from}`, `run:${output.run.runId}`)
                  .pipe(Effect.catchCause(cause => Effect.logWarning('artifacts: the forked run does not hold its source prompt texts', cause))),
              ),
          }),
        ),
        ...modelsAttachments({
          get: id =>
            Effect.flatMap(invoke(artifactsGet, { id }), found =>
              found.artifact.size > maxResolvedBytes ? Effect.succeed(found) : invoke(artifactsGet, { id, include: 'base64' }),
            ),
          maxInlineTextChars: settings.maxInlineTextChars,
          maxImagesPerRequest: settings.maxImagesPerRequest,
          toolAllowlist: settings.toolAttachments,
          materialize: settings.materializeUploads ? materializeUpload : undefined,
        }).map(whenLoaded),
        ...(options.expose === false ? [] : [whenLoaded(exposures)]),
        // Its leftover kind: contributed only when the leftovers plugin is in the generation too.
        ...artifactLeftovers({ heldAmong: entries.heldAmong }),
      ]
    }),
  })

/** How many threads the all-threads view reads: the most recently updated. */
const mediaThreads = 200

/** How many files one image pattern in a message may add: a `*.png` in a big workspace stays a sample, not the whole tree. */
const mediaPatternLimit = 24

/** The config fields only: `root`, `baseDir`, `expose`, `localParticipant` and `dns` come from the runtime, not from config. */
const configOf = (options: ArtifactsPluginOptions): ArtifactsOptions => ({
  ...(options.store === undefined ? {} : { store: options.store }),
  ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
  ...(options.maxTotalBytes === undefined ? {} : { maxTotalBytes: options.maxTotalBytes }),
  ...(options.retentionDays === undefined ? {} : { retentionDays: options.retentionDays }),
  ...(options.handleTtlSeconds === undefined ? {} : { handleTtlSeconds: options.handleTtlSeconds }),
  ...(options.maxInlineTextChars === undefined ? {} : { maxInlineTextChars: options.maxInlineTextChars }),
  ...(options.maxImagesPerRequest === undefined ? {} : { maxImagesPerRequest: options.maxImagesPerRequest }),
  ...(options.allowPrivateUrls === undefined ? {} : { allowPrivateUrls: options.allowPrivateUrls }),
  ...(options.allowHosts === undefined ? {} : { allowHosts: options.allowHosts }),
  ...(options.maxRedirects === undefined ? {} : { maxRedirects: options.maxRedirects }),
  ...(options.allowRemotePaths === undefined ? {} : { allowRemotePaths: options.allowRemotePaths }),
  ...(options.fetchTimeoutSeconds === undefined ? {} : { fetchTimeoutSeconds: options.fetchTimeoutSeconds }),
  ...(options.toolAttachments === undefined ? {} : { toolAttachments: options.toolAttachments }),
  ...(options.uploadEarly === undefined ? {} : { uploadEarly: options.uploadEarly }),
  ...(options.materializeUploads === undefined ? {} : { materializeUploads: options.materializeUploads }),
  ...(options.agentHearsPageErrors === undefined ? {} : { agentHearsPageErrors: options.agentHearsPageErrors }),
})
