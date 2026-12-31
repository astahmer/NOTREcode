import { KeyIdentities } from '@notrecode/runtime-contracts/key-identity'
import { ContentHash } from '@notrecode/kernel/hash'
import { PluginTag } from '@notrecode/runtime-contracts/plugin-tag'
import { SettingsCategory } from '@notrecode/runtime-contracts/settings-category'
import { Clock, Duration, Effect, FileSystem, Option, Path, Ref, Schema } from 'effect'
import { HttpClient } from 'effect/http'
import { type CatalogSource, type MarketSignature, type MarketSourceStatus, MarketFeature } from './contracts.ts'
import { Store } from './store.ts'

/**
 * The plugin catalogs (marketplace-plan D7, D14): 1..N static `notrecode.catalog.json` files, the NOTREcode repository's
 * by default, each fetched over HTTPS, cached on its own under the installation home and merged into `plugins.catalog`,
 * the first source winning an id clash. A failed fetch answers with that source's last copy, or with none: Discover never
 * stops on the network. Each release may carry a did:key signature over its id, version, source and integrity (D12); the
 * verdict is shown, never enforced.
 */

const catalogFile = 'notrecode.catalog.json'
const defaultUrl = `https://raw.githubusercontent.com/astahmer/notrecode/main/plugins/plugin-manager/registry/${catalogFile}`
const defaultSources: ReadonlyArray<CatalogSource> = [{ url: defaultUrl, name: 'notrecode' }]

const githubSource = /^github:([\w.-]+)\/([\w.-]+)(?:#([^:]+))?(?::(.+))?$/u
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The URL a source is fetched from: an https URL as written, `github:owner/repo[#ref][:path]` as its raw file (ref HEAD and
 * the catalog file at the root by default), plain http only on this machine; `null` for anything else.
 */
const resolveSource = (url: string): string | null => {
  const github = githubSource.exec(url)
  if (github !== null) return `https://raw.githubusercontent.com/${github[1]}/${github[2]}/${github[3] ?? 'HEAD'}/${github[4] ?? catalogFile}`
  if (!URL.canParse(url)) return null
  const parsed = new URL(url)
  if (parsed.protocol === 'https:') return url
  return parsed.protocol === 'http:' && loopbackHosts.has(parsed.hostname) ? url : null
}

/** What a card and the sources list call a source: its own name, owner/repo for GitHub, else the host. */
const nameOf = (source: CatalogSource) => {
  if (source.name !== undefined) return source.name
  if (source.url === defaultUrl) return 'notrecode'
  const github = githubSource.exec(source.url)
  if (github !== null) return `${github[1]}/${github[2]}`
  return URL.canParse(source.url) ? new URL(source.url).hostname : source.url
}

const IndexScreenshot = Schema.Struct({ desktop: Schema.String, phone: Schema.optionalKey(Schema.String) })

/** One release as `notrecode.catalog.json` lists it. */
const IndexRelease = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  description: Schema.String,
  /** What `plugins.install` takes: `npm:<name>@<version>` (D8), `github:owner/repo#tag`, a tarball URL. */
  source: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
  integrity: Schema.optionalKey(Schema.String),
  pitch: Schema.optionalKey(Schema.String),
  area: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  icon: Schema.optionalKey(Schema.String),
  recommended: Schema.optionalKey(Schema.Boolean),
  useCases: Schema.optionalKey(Schema.Array(Schema.String)),
  features: Schema.optionalKey(Schema.Array(MarketFeature)),
  screenshots: Schema.optionalKey(Schema.Array(IndexScreenshot)),
  signature: Schema.optionalKey(Schema.Struct({ did: Schema.String, sig: Schema.String })),
  /** Where the plugin's own `notrecode.plugin.json` lives (its repository's raw URL), so a reader can check the index against it. */
  manifest: Schema.optionalKey(Schema.String),
  /** Document version 2: the subdirectory of `source` that holds the plugin (a monorepo layout). */
  path: Schema.optionalKey(Schema.String),
})
type IndexRelease = typeof IndexRelease.Type

/** One pack (a shareable setup of agents, skills, triggers, MCP servers and prompts) as version 2 documents list it. */
const IndexPack = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  description: Schema.String,
  /** What `packs.install` takes: a pack directory, a Claude Code folder or marketplace entry, a git URL. */
  source: Schema.NonEmptyString,
  version: Schema.optionalKey(Schema.String),
  integrity: Schema.optionalKey(Schema.String),
  /** Document version 2: the subdirectory of `source` that holds the pack. */
  path: Schema.optionalKey(Schema.String),
})
type IndexPack = typeof IndexPack.Type

/** Entries decode one by one, so one malformed release costs that release, not the index. */
const IndexDocument = Schema.Struct({
  /** 1: plugins only; 2 adds `packs` and a release's `path`. */
  version: Schema.Literals([1, 2]),
  plugins: Schema.Array(Schema.Json),
  packs: Schema.optionalKey(Schema.Array(Schema.Json)),
})
const decodeDocument = Schema.decodeUnknownOption(Schema.fromJsonString(IndexDocument))
const decodeRelease = Schema.decodeUnknownOption(IndexRelease)
const decodePack = Schema.decodeUnknownOption(IndexPack)
const isTag = Schema.is(PluginTag)
const isCategory = Schema.is(SettingsCategory)

const CacheFile = Schema.Struct({
  url: Schema.String,
  fetchedAt: Schema.Number,
  text: Schema.String,
  /** The release ids this copy listed, so the next fetch can say what arrived; absent on copies written before this. */
  ids: Schema.optionalKey(Schema.Array(Schema.String)),
  /** What arrived over the copy this one replaced, kept so reading the cached copy still says it. */
  arrived: Schema.optionalKey(Schema.Number),
})
const decodeCache = Schema.decodeUnknownOption(Schema.fromJsonString(CacheFile))
const encodeCache = Schema.encodeSync(Schema.fromJsonString(CacheFile))

/** A release with its signature checked and its free-text fields narrowed to what the catalog shows. */
export interface IndexedRelease {
  readonly release: IndexRelease
  readonly area: SettingsCategory | null
  readonly tags: ReadonlyArray<PluginTag>
  readonly signature: MarketSignature
  readonly signer: string | null
  /** The name of the source that listed it. */
  readonly listedBy: string
}

/** A pack with the name of the source that listed it. */
export interface IndexedPack {
  readonly pack: IndexPack
  readonly listedBy: string
}

interface SourceAnswer {
  readonly status: MarketSourceStatus
  readonly releases: ReadonlyArray<IndexedRelease>
  readonly packs: ReadonlyArray<IndexedPack>
}

/** The bytes a publisher signs: the four fields that pin what gets installed. */
const signedPayload = (release: Pick<IndexRelease, 'id' | 'version' | 'source' | 'integrity'>) => ({
  id: release.id,
  version: release.version,
  source: release.source,
  integrity: release.integrity ?? null,
})

const verified = Effect.fn('plugin index release verify')(function* (identities: KeyIdentities['Service'], release: IndexRelease, listedBy: string) {
  const narrowed = {
    release,
    listedBy,
    area: release.area !== undefined && isCategory(release.area) ? release.area : null,
    tags: (release.tags ?? []).filter(isTag),
  }
  if (release.signature === undefined) {
    const unsigned: IndexedRelease = { ...narrowed, signature: 'unsigned', signer: null }
    return unsigned
  }
  const holds = yield* identities.verify({ did: release.signature.did, payload: signedPayload(release), signature: release.signature.sig })

  const checked: IndexedRelease = holds
    ? { ...narrowed, signature: 'verified', signer: release.signature.did }
    : { ...narrowed, signature: 'mismatch', signer: null }
  return checked
})

/** Releases of one index text; `null` when the text is not an index at all. */
const parse = Effect.fn('plugin index parse')(function* (identities: KeyIdentities['Service'], text: string, listedBy: string) {
  const document = decodeDocument(text)
  if (Option.isNone(document)) return null
  const decoded = document.value.plugins.map(each => decodeRelease(each))
  const releases = decoded.flatMap(each => (Option.isSome(each) ? [each.value] : []))
  const checked = yield* Effect.forEach(releases, release => verified(identities, release, listedBy), { concurrency: 'unbounded' })
  const packs = (document.value.packs ?? []).flatMap(each => {
    const decodedPack = decodePack(each)
    return Option.isSome(decodedPack) ? [{ pack: decodedPack.value, listedBy }] : []
  })
  const skippedPacks = (document.value.packs ?? []).length - packs.length

  return { releases: checked, packs, skipped: decoded.length - releases.length + skippedPacks }
})

/**
 * The copy of the default catalog this build carries (the repository file the default URL reads on main): what
 * Discover lists when the fetch fails and no copy was cached yet, so a first run offline still has the catalog.
 */
const bundled = Effect.promise(() => import('../registry/notrecode.catalog.json', { with: { type: 'json' } })).pipe(
  Effect.map(module => JSON.stringify(module.default)),
)

/** The releases one catalog text lists, signatures checked; `null` when the text is not a catalog. */
const releasesOf = Effect.fn('plugin catalog releases read')(function* (text: string) {
  return yield* parse(yield* KeyIdentities, text, 'notrecode')
})

/** A screenshot the index links by URL rather than a file inside a package. */
const isRemote = (file: string) => /^https?:\/\//u.test(file)

const indexHint =
  'Check the address with `notre plugins catalog sources`, remove it with `notre plugins catalog remove-source <name>`, or turn catalogs off with catalog.enabled: false.'

/** A failed fetch is not retried on every Discover keystroke: the next one waits this long, unless asked to refresh. */
const retryAfter = Duration.minutes(1)

/** How many sources are fetched at once. */
const fetchConcurrency = 4

/** A short, stable file name per source URL: the cache file also stores the URL, so a collision only misses. */
const cacheKey = (url: string) => ContentHash.short(url)

const make = Effect.fn('plugin index make')(function* (options: {
  readonly home: string
  readonly sources: ReadonlyArray<CatalogSource>
  readonly maxAge: Duration.Duration
  readonly timeout: Duration.Duration
  readonly http: HttpClient.HttpClient
  readonly identities: KeyIdentities['Service']
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const cacheDirectory = path.join(options.home, 'cache', 'plugin-index')
  const lastFailure = yield* Ref.make<ReadonlyMap<string, number>>(new Map())
  const client = HttpClient.filterStatusOk(options.http)

  const cachePathOf = (url: string) => path.join(cacheDirectory, `${cacheKey(url)}.json`)
  const cached = (url: string) =>
    fs.readFileString(cachePathOf(url)).pipe(
      Effect.map(text => Option.getOrNull(decodeCache(text))),
      Effect.orElseSucceed(() => null),
      Effect.map(copy => (copy !== null && copy.url === url ? copy : null)),
    )

  const fetched = (url: string) =>
    client.get(url).pipe(
      Effect.flatMap(response => response.text),
      Effect.timeout(options.timeout),
      Effect.withSpan('plugin index fetch', { attributes: { url } }),
    )

  const answer = (
    source: { readonly name: string; readonly url: string },
    state: MarketSourceStatus['state'],
    copy: { readonly fetchedAt: number | null; readonly text: string; readonly arrived?: number | undefined },
    detail: string | null,
  ) =>
    Effect.gen(function* () {
      const parsed = yield* parse(options.identities, copy.text, source.name)
      const base = { name: source.name, url: source.url, fetchedAt: copy.fetchedAt, new: copy.arrived ?? 0, shadowed: [] }
      if (parsed === null)
        return {
          status: { ...base, state: 'unreachable' as const, releases: 0, detail: `${source.url} is not a plugin catalog (version 1 or 2). ${indexHint}` },
          releases: [],
          packs: [],
        } satisfies SourceAnswer
      const skipped =
        parsed.skipped === 0
          ? null
          : `${parsed.skipped} entr${parsed.skipped === 1 ? 'y is' : 'ies are'} not the shape a catalog release has and are not listed.`

      return {
        status: { ...base, state, releases: parsed.releases.length, detail: [detail, skipped].filter(each => each !== null).join(' ') || null },
        releases: parsed.releases,
        packs: parsed.packs,
      } satisfies SourceAnswer
    })

  const readSource = Effect.fn('plugin index source read')(function* (source: CatalogSource, refresh: boolean, only: string | undefined) {
    const named = { name: nameOf(source), url: source.url }
    const unreachable = (detail: string): SourceAnswer => ({
      status: { ...named, state: 'unreachable', fetchedAt: null, releases: 0, new: 0, shadowed: [], detail },
      releases: [],
      packs: [],
    })
    const url = resolveSource(source.url)
    if (url === null)
      return unreachable(
        `${source.url} is not an https URL or github:owner/repo[#ref][:path]. Remove it with \`notre plugins catalog remove-source ${named.name}\`.`,
      )
    const now = yield* Clock.currentTimeMillis
    const usable = yield* cached(url)
    // `only` narrows the refresh to one source; with no `only`, `refresh` fetches them all.
    const fresh = only !== undefined ? only === url : refresh
    if (!fresh && usable !== null && now - usable.fetchedAt < Duration.toMillis(options.maxAge)) return yield* answer(named, 'fresh', usable, null)
    const failedAt = (yield* Ref.get(lastFailure)).get(url)
    const backingOff = !fresh && failedAt !== undefined && now - failedAt < Duration.toMillis(retryAfter)
    const text = backingOff ? Option.none<string>() : yield* fetched(url).pipe(Effect.option)
    if (Option.isSome(text)) {
      yield* Ref.update(lastFailure, failures => new Map([...failures].filter(([each]) => each !== url)))
      const copy = { url, fetchedAt: now, text: text.value }
      const answered = yield* answer(named, 'fresh', copy, null)
      // What this fetch added over the copy it replaced; a first fetch has no baseline and says nothing arrived.
      const before = new Set(usable?.ids ?? [])
      const arrived = usable === null || usable.ids === undefined ? 0 : answered.releases.filter(each => !before.has(each.release.id)).length
      const ids = answered.releases.map(each => each.release.id)
      yield* fs
        .makeDirectory(cacheDirectory, { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(cachePathOf(url), encodeCache({ ...copy, ids, arrived }))), Effect.ignore)

      return { ...answered, status: { ...answered.status, new: arrived } } satisfies SourceAnswer
    }
    if (!backingOff) yield* Ref.update(lastFailure, failures => new Map([...failures, [url, now]]))
    const why = `${source.url} did not answer.`
    if (usable !== null) return yield* answer(named, 'stale', usable, `${why} Showing the copy fetched earlier; Refresh fetches it again.`)
    if (url === defaultUrl)
      return yield* answer(named, 'stale', { fetchedAt: null, text: yield* bundled }, 'Showing the catalog this build carries; Refresh fetches it again.')

    return unreachable(`${why} ${indexHint}`)
  })

  /**
   * One address fetched now, ignoring any cached copy (registries.md R3): what a preview of adding it shows. A copy that
   * is a catalog is cached, so adding the source afterwards reads it instead of fetching again; text that is not a
   * catalog is never cached, so a fixed file answers on the next try.
   */
  const probe = Effect.fn('plugin index probe')(function* (source: CatalogSource) {
    const named = { name: nameOf(source), url: source.url }
    const url = resolveSource(source.url)
    if (url === null)
      return yield* Store.failed(`${source.url} is not a catalog source`, 'Give an https URL of a notrecode.catalog.json, or github:owner/repo[#ref][:path].')
    const text = yield* fetched(url).pipe(Effect.option)
    if (Option.isNone(text))
      return {
        status: {
          ...named,
          state: 'unreachable' as const,
          fetchedAt: null,
          releases: 0,
          new: 0,
          shadowed: [],
          detail: `${source.url} did not answer. Check the address, then retry.`,
        },
        releases: [],
        packs: [],
      } satisfies SourceAnswer
    const parsed = yield* parse(options.identities, text.value, named.name)
    if (parsed === null) {
      const notCatalog = yield* answer(named, 'unreachable', { fetchedAt: null, text: text.value }, null)
      return notCatalog
    }
    const now = yield* Clock.currentTimeMillis
    const copy = { url, fetchedAt: now, text: text.value, ids: parsed.releases.map(each => each.release.id), arrived: 0 }
    yield* fs.makeDirectory(cacheDirectory, { recursive: true }).pipe(Effect.andThen(fs.writeFileString(cachePathOf(url), encodeCache(copy))), Effect.ignore)
    const skipped =
      parsed.skipped === 0 ? null : `${parsed.skipped} entr${parsed.skipped === 1 ? 'y is' : 'ies are'} not the shape a catalog release has and are not listed.`

    return {
      status: { ...named, state: 'fresh' as const, fetchedAt: now, releases: parsed.releases.length, new: 0, shadowed: [], detail: skipped },
      releases: parsed.releases,
      packs: parsed.packs,
    } satisfies SourceAnswer
  })

  /** Every source, fetched concurrently and merged in list order: an id a source earlier in the list has is shadowed. */
  const read = Effect.fn('plugin index read')(function* (input: { readonly refresh: boolean; readonly only?: string | undefined }) {
    const answers = yield* Effect.forEach(options.sources, source => readSource(source, input.refresh, input.only), { concurrency: fetchConcurrency })
    // One namespace for ids: a pack an earlier source lists shadows a later one exactly as a plugin does.
    const seen = new Set<string>()
    const merged = answers.map(each => {
      const kept = each.releases.filter(release => !seen.has(release.release.id))
      const keptPacks = each.packs.filter(entry => !seen.has(entry.pack.id))
      const shadowed = [
        ...each.releases.filter(release => seen.has(release.release.id)).map(release => release.release.id),
        ...each.packs.filter(entry => seen.has(entry.pack.id)).map(entry => entry.pack.id),
      ]
      for (const release of kept) seen.add(release.release.id)
      for (const entry of keptPacks) seen.add(entry.pack.id)
      return { status: { ...each.status, shadowed }, releases: kept, packs: keptPacks }
    })

    return {
      sources: merged.map(each => each.status),
      releases: merged.flatMap(each => each.releases),
      packs: merged.flatMap(each => each.packs),
    }
  })

  /** The largest screenshot served from the index: the same 2 MB a built-in's may weigh. */
  const screenshotBytes = 2 * 1024 * 1024
  const imageTypes = ['image/png', 'image/webp', 'image/jpeg'] as const

  /** One screenshot an index release names, fetched server-side so the browser never loads a remote URL. */
  const screenshot = Effect.fn('plugin index screenshot fetch')(function* (input: { readonly id: string; readonly file: string }) {
    const { releases } = yield* read({ refresh: false })
    const release = releases.find(each => each.release.id === input.id)
    const named = release?.release.screenshots?.some(pair => pair.desktop === input.file || pair.phone === input.file) === true
    if (!named || !isRemote(input.file))
      return yield* Store.failed(
        `${input.file} is not a screenshot the plugin catalog names for ${input.id}`,
        `Ask for one of the files \`notre plugins catalog --query ${input.id}\` lists under screenshots.`,
      )
    const response = yield* client
      .get(input.file)
      .pipe(Effect.mapError(() => Store.failed(`${input.file} did not answer`, 'Retry later, or open the plugin’s homepage.')))
    const declared = (response.headers['content-type'] ?? '').split(';')[0]?.trim() ?? ''
    const mediaType = imageTypes.find(each => each === declared)
    if (mediaType === undefined) return yield* Store.failed(`${input.file} is not a PNG, WebP or JPEG image`, 'Ask its author to link an image file.')
    const bytes = new Uint8Array(yield* response.arrayBuffer.pipe(Effect.mapError(() => Store.failed(`${input.file} broke off`, 'Retry later.'))))
    if (bytes.byteLength > screenshotBytes)
      return yield* Store.failed(`${input.file} is over 2 MB`, 'Ask its author for a smaller screenshot (2000×1250 PNG fits).')

    return { mediaType, bytes }
  })

  return { read, probe, screenshot }
})

export class PluginIndex {
  static readonly defaultUrl = defaultUrl
  static readonly defaultSources = defaultSources
  static readonly resolveSource = resolveSource
  static readonly nameOf = nameOf
  static readonly signedPayload = signedPayload
  static readonly isRemote = isRemote
  static readonly make = make
  static readonly bundled = bundled
  static readonly releasesOf = releasesOf
}
