import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Participant, type ParticipantKind, withInvocation } from '@notrecode/kernel/invocation'
import { mintId } from '@notrecode/kernel/id-prefix'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { modelsInvoke, modelsRecommend } from '@notrecode/models/contracts'
import { participantsGet } from '@notrecode/participants/contracts'
import { type Exposure, exposeTools } from '@notrecode/runtime-contracts/exposure'
import { migrate } from '@notrecode/storage'
import { type Message, messagesList, threadsGet } from '@notrecode/threads/contracts'
import { Clock, Context, Effect, Layer, Schema, Stream } from 'effect'
import { Digest, Kdf, Password, SecureRandom } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'
import { SqlClient } from 'effect/sql'
import {
  type ShareLink,
  type ShareLinkScope,
  ShareLinksFailure,
  type ShareOpenResult,
  type SharePolicy,
  type ShareScope,
  type ShareSelection,
  ShareLinksOptions,
  operations,
  resolveShareLinksOptions,
  shareLinksCreate,
  shareLinksDownload,
  shareLinksList,
  shareLinksOpen,
  shareLinksPreview,
  shareLinksReset,
  shareLinksRevoke,
  shareLinksSummarize,
} from './contracts.ts'
import { ShareEntries, SharePage, type RedactionReport, type ShareEntry } from './page.ts'
import { makeShareLinksStore, migrations, type StoredShareLink } from './store.ts'

/** `plugins.builtin.share-links.config` plus the seams the host (or a test) needs. */
export interface ShareLinksPluginOptions extends ShareLinksOptions {
  /** Test and host injection: a smaller PBKDF2 cost or a fixed clock. Omitted uses `effect/crypto`. */
  readonly now?: Effect.Effect<number> | undefined
  /** Test injection: the bytes a token and a share id are minted from. Omitted uses `effect/crypto`. */
  readonly random?: { readonly randomBytes: (size: number) => Effect.Effect<Uint8Array> } | undefined
  /**
   * The installation owner (the runtime's configured participant): it lists and revokes every link. Everyone else sees
   * and revokes only the links they created. Omitted: only a link's creator manages it.
   */
  readonly owner?: Participant | undefined
}

/** What a share id names, and what keeps a copied id out of the CLI's flag parser (`mintId`). */
const shareIdPrefix = 'shr_'
const tokenPrefix = 'msl_'
/** Both expiry choices at once: named as the command's flags and as the operation's fields, since either caller reads it. */
const bothHint = 'Pass either --expires-in-hours or --never-expires (expiresInHours or neverExpires), not both.'
const dayMillis = 24 * 60 * 60 * 1000
const excerptChars = 120
const summaryOutputTokens = 800

const summarySystem =
  'You write a short summary of a conversation between people and an AI coding agent, for a public read-only page. ' +
  'Plain prose, a few short paragraphs separated by blank lines, no headings, no links, no names of files outside the project. ' +
  'Never repeat a credential, a token or a redaction marker. Say what was asked, what was done and how it ended.'

/** A file name a browser saves without asking: the redacted title's words, then the day it was made. */
const fileNameOf = (title: string, at: number): string => {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '')
  return `${slug === '' ? 'thread' : slug}-${new Date(at).toISOString().slice(0, 10)}.html`
}

/** The scope `shareLinks.list` shows: a summary's text stays in the snapshot only. */
const linkScopeOf = (scope: ShareScope): ShareLinkScope => (scope.kind === 'summary' ? { kind: 'summary' } : scope)
const grantTtlMillis = 12 * 60 * 60 * 1000
const viewWindowMillis = 60 * 1000
const passphraseWindowMillis = 15 * 60 * 1000
/** Bounded maps: a viewer that never returns cannot grow the process. Past this many keys, the oldest go first. */
const maxTracked = 10_000

const failure = (reason: ShareLinksFailure['reason'], message: string, hint: string) => new ShareLinksFailure({ reason, message, hint })

/** The creator's own read failed: the link cannot show a thread its creator may no longer read. */
const unreadable = (thread: string) =>
  failure(
    'forbidden',
    `the thread ${thread} cannot be read as the person who created this link`,
    'Ask for a new link from someone who can still read the thread.',
  )

/** `effect/crypto`'s own errors never reach a caller as themselves: a share-links failure says what to do next. */
const cryptoFailure = (cause: { readonly message: string }) =>
  failure('storage', `the passphrase could not be hashed or verified: ${cause.message}`, 'Check the runtime has WebCrypto (Node 24 or a browser), then retry.')

/** One rate-limit window: the timestamps inside it, newest last. */
const withinWindow = (times: ReadonlyArray<number>, now: number, window: number): ReadonlyArray<number> => times.filter(time => now - time < window)

/** Keeps `entries` bounded by dropping the least recently inserted keys (a Map iterates in insertion order). */
const remember = <A>(map: Map<string, A>, key: string, value: A): void => {
  map.set(key, value)
  if (map.size <= maxTracked) return
  const oldest = map.keys().next()
  if (!oldest.done) map.delete(oldest.value)
}

/** How each share-links operation reaches the CLI and tools; exported so its renders are tested as data. */
export const shareLinksExposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: shareLinksCreate.id,
    cli: { positional: ['thread'], capabilities: [] },
    render: { _tag: 'Text', lines: ['{path}', 'this link is shown once: copy it now.'] },
  },
  {
    _tag: 'Tool',
    operation: shareLinksList.id,
    cli: { flags: { includeInactive: 'all' }, capabilities: [] },
    render: {
      _tag: 'Table',
      columns: [
        { label: 'id', value: '{id}' },
        { label: 'mode', value: '{mode}' },
        { label: 'views', value: '{views}' },
        { label: 'expires', value: '{expiresAt|time}' },
      ],
      empty: 'no share link.',
    },
  },
  { _tag: 'Tool', operation: shareLinksRevoke.id, destructive: true, cli: { positional: ['id'], capabilities: [] } },
  // `notre share-links reset <id> --yes` (M61): the old link stops at once, so it asks like revoke does.
  {
    _tag: 'Tool',
    operation: shareLinksReset.id,
    destructive: true,
    cli: { positional: ['id'], capabilities: [] },
    render: {
      _tag: 'Text',
      lines: ['{path}', 'expires: {share.expiresAt|time|default:never}', 'the old link no longer opens; this one is shown once: copy it now.'],
    },
  },
  {
    _tag: 'Tool',
    operation: shareLinksPreview.id,
    cli: { positional: ['thread'], capabilities: [] },
    render: { _tag: 'Text', lines: ['{secrets} secrets, {paths} paths hidden', 'publish: {policy.publish}'] },
  },
  { _tag: 'Tool', operation: shareLinksSummarize.id, cli: { positional: ['thread'], capabilities: [] }, render: { _tag: 'Text', lines: ['{text}'] } },
  { _tag: 'Tool', operation: shareLinksDownload.id, cli: { positional: ['thread'], capabilities: [] }, render: { _tag: 'Text', lines: ['{filename}'] } },
  {
    _tag: 'Internal',
    operation: shareLinksOpen.id,
    reason: "the /share/ route's seam; the token is the credential, so it is not offered as a tool",
  },
]

const exposures = exposeTools({ name: 'share-links', entries: shareLinksExposures })

/**
 * Read-only public links to a thread (VISION §5.13). Off by default: publishing a thread is opt-in. A link stores only a
 * SHA-256 token hash and, when protected, a PBKDF2-SHA256 PHC string; the page is text only, redacted, and the route
 * sends a strict CSP. Rate limits and passphrase grants live in memory and reset with the process.
 */
export const shareLinksPlugin = (options: ShareLinksPluginOptions = {}) =>
  definePlugin({
    id: 'share-links',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = resolveShareLinksOptions(yield* Schema.decodeUnknownEffect(ShareLinksOptions)(options))
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'share-links', migrations })
      const store = makeShareLinksStore(sql)
      const crypto = yield* Layer.build(
        Password.layer({ algorithm: Kdf.pbkdf2({ hash: Digest.sha256, iterations: settings.passphraseIterations }) }).pipe(
          Layer.provideMerge(Layer.mergeAll(Digest.layerWebCrypto, SecureRandom.layerWebCrypto, Kdf.layerWebCrypto)),
        ),
      )
      const passwords = Context.get(crypto, Password.Password)
      const digest = Context.get(crypto, Digest.Digest)
      const random = options.random ?? Context.get(crypto, SecureRandom.SecureRandom)
      const now = options.now ?? Clock.currentTimeMillis

      /** Grants (passphrase verified) and per-client view windows: process memory, bounded. */
      const grants = new Map<string, { readonly shareId: string; readonly expiresAt: number }>()
      const views = new Map<string, ReadonlyArray<number>>()
      const misses = new Map<string, ReadonlyArray<number>>()

      const randomToken = Effect.map(random.randomBytes(32), bytes => Base64Url.encode(bytes))
      const hashToken = (token: string) => digest.digestHex(Digest.sha256, new TextEncoder().encode(token))

      const creatorOf = (participant: { readonly id: string; readonly kind: ParticipantKind }) => ({ id: participant.id, kind: participant.kind })

      /** The installation owner manages every link; nobody else manages one it did not create. */
      const isOwner = (participantId: string): boolean => options.owner !== undefined && options.owner.id === participantId

      const shareOfToken = (token: string) =>
        Effect.gen(function* () {
          const row = yield* store.byTokenHash(yield* hashToken(token))
          if (row === null) return null
          const at = yield* now

          const { share } = row
          if (share.revokedAt !== null) return null
          if (share.expiresAt !== null && share.expiresAt <= at) return null
          return row
        })

      const entriesOf = (messages: ReadonlyArray<Message>, include: 'text' | 'text-and-tool-names') => SharePage.project(messages, include, settings.maxChars)

      /**
       * What this caller may publish here. `publicPages` decides who publishes at all; a link that never expires is the
       * owner's, or anyone's when the configured default is no expiry.
       */
      const policyOf = (participantId: string): SharePolicy => {
        const owner = isOwner(participantId)
        const publish = settings.publicPages === 'off' ? 'off' : settings.publicPages === 'admins' && !owner ? 'admins-only' : 'allowed'
        return { publish, never: owner || settings.defaultExpiryDays === 0, defaultExpiryDays: settings.defaultExpiryDays }
      }

      /** Create, summarize and download all make something public (or bound for it): each asks this first. */
      const mayPublish = (participantId: string) => {
        const { publish } = policyOf(participantId)
        if (publish === 'off')
          return Effect.fail(
            failure(
              'forbidden',
              'public pages are turned off on this installation',
              'The installation owner can turn them on: notre config set plugins.builtin.share-links.config.publicPages everyone (or admins).',
            ),
          )
        if (publish === 'admins-only')
          return Effect.fail(
            failure(
              'forbidden',
              'only the installation owner may publish a public page here',
              'Ask the installation owner to publish it, or to set plugins.builtin.share-links.config.publicPages to everyone.',
            ),
          )
        return Effect.void
      }

      const invalidRange = (scope: ShareScope) =>
        scope.kind === 'range' && scope.toSeq < scope.fromSeq
          ? Effect.fail(failure('invalid', `the range ends at ${scope.toSeq}, before it starts at ${scope.fromSeq}`, 'Pick a `toSeq` at or after `fromSeq`.'))
          : Effect.void

      /** The thread as the caller reads it: members' guards on threads.get decide whether they may. */
      const callerThread = (kernel: KernelShape, thread: string) =>
        kernel
          .invoke(threadsGet, { thread })
          .pipe(
            Effect.mapError(cause =>
              cause._tag === 'ThreadNotFound'
                ? failure('not-found', `no thread ${thread}`, 'List the threads with threads.list and share one of those ids.')
                : failure('storage', `the thread ${thread} could not be read: ${cause.message}`, 'Retry; if it keeps failing, check the SQLite file.'),
            ),
          )

      /** The newest `maxMessages`, oldest first, read as the caller. */
      const newest = (kernel: KernelShape, thread: string) =>
        kernel.invoke(messagesList, { thread, order: 'desc', limit: settings.maxMessages }).pipe(
          Effect.map(page => [...page.messages].reverse()),
          Effect.mapError(() => unreadable(thread)),
        )

      /** The messages a scope selects, read as the caller: a range reads from its first seq, at most `maxMessages`. */
      const selectedMessages = (kernel: KernelShape, thread: string, scope: ShareScope, hidden: ReadonlyArray<number>) =>
        Effect.gen(function* () {
          const messages =
            scope.kind === 'range'
              ? yield* kernel
                  .invoke(messagesList, {
                    thread,
                    order: 'asc',
                    cursor: scope.fromSeq - 1,
                    limit: Math.min(scope.toSeq - scope.fromSeq + 1, settings.maxMessages),
                  })
                  .pipe(
                    Effect.map(page => page.messages.filter(message => message.seq <= scope.toSeq)),
                    Effect.mapError(() => unreadable(thread)),
                  )
              : scope.kind === 'whole'
                ? yield* newest(kernel, thread)
                : []
          const left = new Set(hidden)

          return messages.filter(message => !left.has(message.seq))
        })

      /** The display name a summary page credits; the id when no profile answers. Redacted like every public word. */
      const nameOf = (kernel: KernelShape, participant: string) =>
        kernel.invoke(participantsGet, { participant }).pipe(
          Effect.map(profile => profile.name),
          Effect.orElseSucceed(() => participant),
          Effect.map(name => SharePage.redact(name)),
        )

      /**
       * Exactly what a page of this selection serves, read as the caller, after server-side redaction and clipping, and what
       * redaction replaced. Preview, create (snapshot) and download all go through it, so the preview is the page.
       */
      const selectionPage = (kernel: KernelShape, participant: string, selection: ShareSelection) =>
        Effect.gen(function* () {
          const scope = selection.scope ?? { kind: 'whole' as const }
          yield* invalidRange(scope)
          const thread = yield* callerThread(kernel, selection.thread)
          const at = yield* now
          if (scope.kind === 'summary') {
            const page = SharePage.summaryCounted(scope.text, at, settings.maxChars)
            const label = `AI summary, edited by ${yield* nameOf(kernel, participant)}`
            return { thread, scope, at, label, ...page }
          }
          const messages = yield* selectedMessages(kernel, thread.id, scope, selection.hidden ?? [])
          const page = SharePage.projectCounted(messages, selection.include ?? 'text', settings.maxChars)

          return { thread, scope, at, label: null, ...page }
        })

      const outlineOf = (messages: ReadonlyArray<Message>) =>
        messages.map(message => {
          const first = message.parts.find(part => part._tag === 'Text' && part.text.trim().length > 0)
          const excerpt = first?._tag === 'Text' ? SharePage.redact(first.text.replace(/\s+/g, ' ').trim()).slice(0, excerptChars) : ''
          return { seq: message.seq, id: message.id, author: message.author.id, at: message.at, excerpt }
        })

      const preview = (input: ShareSelection) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const page = yield* selectionPage(kernel, invocation.participant.id, input)
          const report: RedactionReport = page.report
          const outline = outlineOf(yield* newest(kernel, page.thread.id))

          return {
            entries: page.entries,
            secrets: report.secrets,
            paths: report.paths,
            spans: report.spans,
            label: page.label,
            outline,
            policy: policyOf(invocation.participant.id),
          }
        }).pipe(Effect.withSpan('share-link preview'))

      const download = (input: ShareSelection) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          yield* mayPublish(invocation.participant.id)
          const page = yield* selectionPage(kernel, invocation.participant.id, input)
          const title = SharePage.redact(page.thread.title)

          return {
            filename: fileNameOf(title, page.at),
            html: SharePage.render({ title, entries: page.entries, live: false, token: '', label: page.label }),
          }
        }).pipe(Effect.withSpan('share-link download'))

      /** The model a draft is written with: the caller's pick, the configured one, else the cheapest that answers. */
      const summaryModel = (kernel: KernelShape, asked: string | undefined) =>
        Effect.gen(function* () {
          const named = asked ?? settings.summaryModel
          if (named !== undefined) return named
          const recommendation = yield* kernel.invoke(modelsRecommend, {}).pipe(Effect.orElseSucceed(() => null))
          if (recommendation === null || !recommendation.usable || recommendation.recommended === null)
            return yield* failure(
              'model',
              'no model can write a summary on this installation',
              'Add a model account (notre models list), or set plugins.builtin.share-links.config.summaryModel, then press Generate again.',
            )

          return recommendation.recommended
        })

      const summarize = (input: ShareSelection & { readonly model?: string }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          if (input.scope?.kind === 'summary')
            return yield* failure('invalid', 'a summary cannot be summarized again', 'Pick the whole thread or a range of messages, then Generate.')
          yield* mayPublish(invocation.participant.id)
          // The model reads only what the page would serve: redacted, clipped, hidden messages left out.
          const page = yield* selectionPage(kernel, invocation.participant.id, input)
          const transcript = page.entries.map(entry => `${entry.author}: ${entry.lines.join('\n')}`).join('\n\n')
          if (transcript.trim() === '') return yield* failure('invalid', 'the selection has no message text to summarize', 'Pick messages that have text.')
          const model = yield* summaryModel(kernel, input.model)
          const text = yield* kernel
            .stream(modelsInvoke, {
              model,
              system: summarySystem,
              messages: [{ role: 'user', content: `Title: ${SharePage.redact(page.thread.title)}\n\n${transcript}` }],
              maxOutputTokens: summaryOutputTokens,
              purpose: 'summary',
            })
            .pipe(
              Stream.runFold(
                () => '',
                (text, part) => (part._tag === 'TextDelta' ? text + part.delta : text),
              ),
              Effect.mapError(cause =>
                failure('model', `the summary model ${model} failed: ${cause.message}`, 'Retry, pick another model, or write the summary by hand.'),
              ),
            )

          // Whatever the model echoed goes through the same redaction before anyone sees it.
          return { text: SharePage.redact(text.trim()), model }
        }).pipe(Effect.withSpan('share-link summarize'))

      /** A live page reads the thread now, as the person who created the link: lost access is the same 404 as revoked. */
      const liveEntries = (kernel: KernelShape, share: ShareLink): Effect.Effect<ReadonlyArray<ShareEntry> | null> =>
        Effect.gen(function* () {
          const page = yield* kernel
            .invoke(messagesList, { thread: share.thread, order: 'desc', limit: settings.maxMessages })
            .pipe(
              withInvocation({
                participant: share.createdBy,
                scope: { thread: share.thread },
                correlationId: `share:${share.id}`,
              }),
            )
            .pipe(Effect.catch(() => Effect.succeed(null)))

          if (page === null) return null
          return entriesOf([...page.messages].reverse(), share.include)
        })

      /** A snapshot was written by this plugin; a row that no longer decodes is a corrupt snapshot, i.e. no page. */
      const storedEntries = (row: StoredShareLink): Effect.Effect<ReadonlyArray<ShareEntry> | null> =>
        row.snapshot === null
          ? Effect.succeed([])
          : Schema.decodeUnknownEffect(Schema.fromJsonString(ShareEntries))(row.snapshot).pipe(Effect.orElseSucceed(() => null))

      const grantIsValid = (shareId: string, grant: string | undefined, at: number): boolean => {
        if (grant === undefined || grant === '') return false
        const found = grants.get(grant)
        if (found === undefined) return false
        const expired = found.expiresAt <= at
        if (expired) grants.delete(grant)
        return !expired && found.shareId === shareId
      }

      /**
       * The thread as the person who created the link reads it. Used for a snapshot, whose stored entries never touch the
       * thread: a purged thread (or one the creator can no longer read) is the same 404 as a revoked link.
       */
      const readableThread = (kernel: KernelShape, share: ShareLink) =>
        kernel.invoke(threadsGet, { thread: share.thread }).pipe(
          withInvocation({ participant: share.createdBy, scope: { thread: share.thread }, correlationId: `share:${share.id}` }),
          Effect.catch(() => Effect.succeed(null)),
        )

      const titleOf = (kernel: KernelShape, thread: string) =>
        kernel.invoke(threadsGet, { thread }).pipe(
          Effect.map(thread_ => thread_.title),
          Effect.catch(() => Effect.succeed('A shared thread')),
        )

      const offer = (kernel: KernelShape, row: StoredShareLink, at: number, token: string, error: string | null, passphraseRequired: boolean) =>
        Effect.gen(function* () {
          const { share } = row
          // The form never names the thread: a token without its passphrase learns nothing, not even a title.
          if (passphraseRequired)
            return {
              status: 401 as const,
              html: SharePage.passphrasePage({ title: 'Protected link', formAction: `/share/${token}`, error }),
              grant: null,
              grantMaxAgeSeconds: 0,
              retryAfterSeconds: null,
            }
          const entries = share.mode === 'live' ? yield* liveEntries(kernel, share) : yield* storedEntries(row)
          if (entries === null) return unavailable()
          // A snapshot renders its stored entries without reading the thread, so it checks the thread itself: the page
          // must not keep publishing a thread `threads.purge` deleted.
          const snapshotThread = share.mode === 'snapshot' ? yield* readableThread(kernel, share) : undefined
          if (snapshotThread === null) return unavailable()
          const title = SharePage.redact(snapshotThread === undefined ? yield* titleOf(kernel, share.thread) : snapshotThread.title)

          return {
            status: 200 as const,
            html: SharePage.render({ title, entries, live: share.mode === 'live', token, label: row.label }),
            grant: null,
            grantMaxAgeSeconds: 0,
            retryAfterSeconds: null,
          }
        })

      const unavailable = () => ({
        status: 404 as const,
        html: SharePage.notFoundPage(),
        grant: null,
        grantMaxAgeSeconds: 0,
        retryAfterSeconds: null,
      })

      const limited = (retryAfterSeconds: number) => ({
        status: 429 as const,
        html: SharePage.rateLimitedPage({ retryAfterSeconds }),
        grant: null,
        grantMaxAgeSeconds: 0,
        retryAfterSeconds,
      })

      /** Never, the hours asked for, else `defaultExpiryDays` (0: never). The caller's right to never was checked first. */
      const expiryOf = (input: { readonly neverExpires?: boolean; readonly expiresInHours?: number }, at: number): number | null => {
        if (input.neverExpires === true) return null
        if (input.expiresInHours !== undefined) return at + input.expiresInHours * 60 * 60 * 1000
        if (settings.defaultExpiryDays === 0) return null
        return at + settings.defaultExpiryDays * dayMillis
      }

      const create = (input: typeof shareLinksCreate.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const caller = invocation.participant.id
          yield* mayPublish(caller)
          const mode = input.mode ?? 'live'
          const scope = input.scope ?? { kind: 'whole' as const }
          const hidden = input.hidden ?? []
          // A live page reads the thread as it grows: a range, a summary or a hidden message only holds still in a snapshot.
          if (mode === 'live' && (scope.kind !== 'whole' || hidden.length > 0))
            return yield* failure('invalid', 'a live link always shows the whole thread', 'Use mode: snapshot to publish a range, a summary or hide messages.')
          if (input.neverExpires === true && input.expiresInHours !== undefined)
            return yield* failure('invalid', 'a link cannot both expire and never expire', bothHint)
          if (input.neverExpires === true && !policyOf(caller).never)
            return yield* failure(
              'forbidden',
              'only the installation owner may publish a page that never expires',
              `Pick an expiry (the default is ${settings.defaultExpiryDays} days), or ask the installation owner to publish it.`,
            )
          // The thread must exist and be the caller's to read: members' guards on threads.get decide that.
          const thread = yield* callerThread(kernel, input.thread)
          const include = input.include ?? 'text'
          const at = yield* now
          const token = `${tokenPrefix}${yield* randomToken}`
          const id = yield* Effect.map(random.randomBytes(16), bytes => mintId(shareIdPrefix, bytes))
          const passphraseHash = input.passphrase === undefined ? null : yield* passwords.hash(input.passphrase).pipe(Effect.mapError(cryptoFailure))
          const page = mode === 'snapshot' ? yield* selectionPage(kernel, caller, { thread: thread.id, scope, hidden, include }) : null
          const expiresAt = expiryOf(input, at)
          const shareRecord = {
            id,
            tokenHash: yield* hashToken(token),
            thread: thread.id,
            mode,
            include,
            passphraseHash,
            createdBy: creatorOf(invocation.participant),
            createdAt: at,
            expiresAt,
            snapshot: page === null ? null : JSON.stringify(page.entries),
            scope: linkScopeOf(scope),
            label: page === null ? null : page.label,
          }
          yield* store.insert(shareRecord)
          const row = yield* store.byTokenHash(shareRecord.tokenHash)
          if (row === null)
            return yield* failure('storage', 'the link was written but cannot be read back', 'Retry; if it keeps failing, check the SQLite file.')

          return { share: row.share, token, path: `/share/${token}` }
        }).pipe(Effect.withSpan('share-link create'))

      const list = (input: { readonly thread?: string; readonly includeInactive?: boolean }) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const at = yield* now
          const links = yield* store.list({ thread: input.thread, includeInactive: input.includeInactive, now: at })

          // A link is its creator's to see: the same list serves every participant, so an unscoped view would hand one
          // callers every thread id another published. The installation owner sees all of them.
          return isOwner(invocation.participant.id) ? links : links.filter(link => link.createdBy.id === invocation.participant.id)
        })

      const revoke = (input: { readonly id: string; readonly confirm: true }) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const at = yield* now
          const share = yield* store.byId(input.id)
          // An unknown id is the store's own not-found: the same refusal a revoke of a missing link has always given.
          if (share !== null && !isOwner(invocation.participant.id) && share.createdBy.id !== invocation.participant.id)
            return yield* failure(
              'forbidden',
              `the link ${input.id} was created by ${share.createdBy.id}, not by this caller`,
              'Only the participant who created a link may revoke it (shareLinks.list shows who did), or the installation owner.',
            )
          return yield* store.revoke({ id: input.id, at })
        })

      /**
       * Reset (M61, D149): a new token for the same row, the expiry restarting from now by create's rule. The old token's
       * hash is overwritten, so it answers the unknown link's 404, and any passphrase grant for the link ends with it.
       * Its creator or the installation owner only, and never while public pages are off: a reset publishes a new link.
       */
      const reset = (input: typeof shareLinksReset.input.Type) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const caller = invocation.participant.id
          const share = yield* store.byId(input.id)
          if (share === null) return yield* failure('not-found', `no share link ${input.id}`, 'List the links with shareLinks.list and reset one of those ids.')
          if (!isOwner(caller) && share.createdBy.id !== caller)
            return yield* failure(
              'forbidden',
              `the link ${input.id} was created by ${share.createdBy.id}, not by this caller`,
              'Only the participant who created a link may reset it (shareLinks.list shows who did), or the installation owner.',
            )
          if (share.revokedAt !== null)
            return yield* failure(
              'invalid',
              `the link ${input.id} was revoked, and its page is gone`,
              'Create a new link from the thread’s Publish tab instead.',
            )
          yield* mayPublish(caller)
          if (input.neverExpires === true && input.expiresInHours !== undefined)
            return yield* failure('invalid', 'a link cannot both expire and never expire', bothHint)
          if (input.neverExpires === true && !policyOf(caller).never)
            return yield* failure(
              'forbidden',
              'only the installation owner may publish a page that never expires',
              `Pick an expiry (the default is ${settings.defaultExpiryDays} days), or ask the installation owner to reset it.`,
            )
          const at = yield* now
          const token = `${tokenPrefix}${yield* randomToken}`
          const rotated = yield* store.rotate({ id: share.id, tokenHash: yield* hashToken(token), expiresAt: expiryOf(input, at) })
          if (rotated === null)
            return yield* failure(
              'invalid',
              `the link ${input.id} was revoked, and its page is gone`,
              'Create a new link from the thread’s Publish tab instead.',
            )

          for (const [grant, held] of grants) if (held.shareId === share.id) grants.delete(grant)
          return { share: rotated, token, path: `/share/${token}` }
        }).pipe(Effect.withSpan('share-link reset'))

      /** The span records which link and which status a page got; the token never enters it. */
      const answer = (shareId: string, result: ShareOpenResult): Effect.Effect<ShareOpenResult> =>
        Effect.map(Effect.annotateCurrentSpan({ shareId, status: result.status }), () => result)

      const open = (input: {
        readonly token: string
        readonly client: string
        readonly passphrase?: string
        readonly grant?: string
        readonly refresh?: boolean
      }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const at = yield* now
          const recentViews = withinWindow(views.get(input.client) ?? [], at, viewWindowMillis)
          if (recentViews.length >= settings.viewsPerMinute) {
            views.set(input.client, recentViews)
            return yield* answer('unknown', limited(Math.max(1, Math.ceil((viewWindowMillis - (at - (recentViews[0] ?? at))) / 1000))))
          }
          remember(views, input.client, [...recentViews, at])

          const row = yield* shareOfToken(input.token)
          if (row === null) return yield* answer('unknown', unavailable())
          const { share } = row
          // Every page of a protected link is the form (or the grant's page), never the messages.
          const protected_ = row.passphraseHash !== null
          if (protected_ && !grantIsValid(share.id, input.grant, at)) {
            if (input.passphrase === undefined) return yield* answer(share.id, yield* offer(kernel, row, at, input.token, null, true))
            const recentMisses = withinWindow(misses.get(share.id) ?? [], at, passphraseWindowMillis)
            if (recentMisses.length >= settings.wrongPassphrasesPer15Minutes) {
              remember(misses, share.id, recentMisses)
              return yield* answer(share.id, limited(Math.max(1, Math.ceil((passphraseWindowMillis - (at - (recentMisses[0] ?? at))) / 1000))))
            }
            const correct = yield* passwords.verify(input.passphrase, row.passphraseHash ?? '').pipe(Effect.catch(() => Effect.succeed(false)))
            if (!correct) {
              remember(misses, share.id, [...recentMisses, at])
              return yield* answer(share.id, yield* offer(kernel, row, at, input.token, 'That passphrase is not right.', true))
            }
            misses.delete(share.id)
            const grant = yield* randomToken
            const expiresAt = share.expiresAt === null ? at + grantTtlMillis : Math.min(at + grantTtlMillis, share.expiresAt)
            remember(grants, grant, { shareId: share.id, expiresAt })
            return yield* answer(share.id, {
              status: 303 as const,
              html: '',
              grant,
              grantMaxAgeSeconds: Math.max(1, Math.floor((expiresAt - at) / 1000)),
              retryAfterSeconds: null,
            })
          }
          const page = yield* offer(kernel, row, at, input.token, null, false)
          if (page.status === 200 && input.refresh !== true) yield* store.countView({ id: share.id, at })
          return yield* answer(share.id, page)
        }).pipe(Effect.withSpan('share-link open'))

      return [
        contribute(shareLinksCreate).impl({ name: 'sqlite', strength: 'default', run: create }),
        contribute(shareLinksList).impl({ name: 'sqlite', strength: 'default', run: list }),
        contribute(shareLinksRevoke).impl({ name: 'sqlite', strength: 'default', run: revoke }),
        contribute(shareLinksReset).impl({ name: 'sqlite', strength: 'default', run: reset }),
        contribute(shareLinksOpen).impl({ name: 'share-page', strength: 'default', run: open }),
        contribute(shareLinksPreview).impl({ name: 'sqlite', strength: 'default', run: preview }),
        contribute(shareLinksSummarize).impl({ name: 'sqlite', strength: 'default', run: summarize }),
        contribute(shareLinksDownload).impl({ name: 'sqlite', strength: 'default', run: download }),
        whenLoaded(exposures),
      ]
    }),
  })
