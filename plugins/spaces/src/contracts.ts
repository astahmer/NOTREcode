import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * A space is a titled tree of Markdown pages that people and agents edit at the same time. The tree is this plugin's;
 * each page body is a drafts document (`@notrecode/drafts`), so an agent edit and a person typing merge in the same CRDT
 * instead of overwriting one another.
 *
 * This file is the wire contract: a page is addressed by uuid or by path (`launch/plan`), every body edit runs as a
 * server-side Yjs edit, and a history keeps one revision per agent edit plus checkpoints of human edits.
 *
 * Adopted, not built: Yjs (MIT, the version drafts pins) for the same reasons drafts gives (pure TypeScript, one update
 * format, a trivial merge). See plugins/spaces/README.md and plans/spaces.md.
 */

/** Rows `spaces.page.history` returns at most. */
export const maxHistoryLimit = 200

/** Pages `spaces.page.history` returns by default. */
export const defaultHistoryLimit = 50

/** Hits `spaces.search` returns at most. */
export const maxSearchLimit = 100

/** Hits `spaces.search` returns by default. */
export const defaultSearchLimit = 20

/** The Markdown of a page or of one edit: any size, like the drafts document that holds it. */
const PageText = Schema.String

const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** A space, by uuid or slug. */
const SpaceAddress = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(400))

/** A page, by uuid or by the full path agents hold (`launch/plan/risks`). */
const PageAddress = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2_000))

/** A title labels a space or a page; the body lives in the CRDT. Trimmed at the boundary. */
const Title = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200))

/** A reference to something else (a thread, a project, a participant): the id only, never a copy of its content. */
const Reference = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200))

/** The scope a space belongs to. `ref` names the thread or project; a team space has none. */
export const SpaceScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('thread'), ref: Reference }),
  Schema.Struct({ kind: Schema.Literal('project'), ref: Reference }),
  Schema.Struct({ kind: Schema.Literal('team') }),
])
export type SpaceScope = typeof SpaceScope.Type

/** A scope as it is stored and returned: a team scope reads back with a null ref. */
export const SpaceScopeSummary = Schema.Struct({ kind: Schema.Literals(['thread', 'project', 'team']), ref: Schema.NullOr(Reference) })
export type SpaceScopeSummary = typeof SpaceScopeSummary.Type

/** A space without its pages. The tree comes from `spaces.get`. */
export const SpaceSummary = Schema.Struct({
  id: Schema.String,
  /** The path segment agents use: unique across the installation, derived from the title. */
  slug: Schema.String,
  title: Title,
  scope: SpaceScopeSummary,
  /** The participant id that created it, kept as a reference. */
  createdBy: Schema.String,
  createdAt: Millis,
  updatedAt: Millis,
})
export type SpaceSummary = typeof SpaceSummary.Type

/** One page without its body: metadata and the path agents address it by. */
export const PageSummary = Schema.Struct({
  id: Schema.String,
  spaceId: Schema.String,
  /** The parent page, or null at the root of a space. */
  parentId: Schema.NullOr(Schema.String),
  /** The last path segment; unique among its siblings. */
  slug: Schema.String,
  title: Title,
  /** `<space-slug>/<page-slug>[/<child-slug>…]`: the address agents and paths use. */
  path: Schema.String,
  /** The order among its siblings, the order of creation. */
  position: Count,
  /** The drafts document that holds the body: what a co-editing client opens with `drafts.get`. */
  draftId: Schema.String,
  createdBy: Schema.String,
  createdAt: Millis,
  updatedAt: Millis,
})
export type PageSummary = typeof PageSummary.Type

/** A page another thread linked to, and the message that said why. */
export const SpaceLink = Schema.Struct({ thread: Reference, message: Schema.NullOr(Schema.String), at: Millis })
export type SpaceLink = typeof SpaceLink.Type

/** A page and its whole body, at one version: what a read, a write and a restore all return. */
export const PageView = Schema.Struct({
  page: PageSummary,
  text: Schema.String,
  /** `drafts.get`'s log position: pass it to `spaces.page.write` as `baseVersion` so a stale whole-body write fails. */
  version: Count,
  /** The newest revision of this page, or 0 when a history was never written. */
  rev: Count,
  /** True when `maxChars` cut the body, so a caller never mistakes a prefix for the page. */
  truncated: Schema.Boolean,
  /** The threads that linked to this page, oldest first: a backlink needs no separate read. */
  links: Schema.Array(SpaceLink),
})
export type PageView = typeof PageView.Type

/** Who wrote a revision and why. `agent` is an operation, `human` a checkpoint of a person's edits, `restore` a rewind. */
export const RevisionKind = Schema.Literals(['agent', 'human', 'restore'])
export type RevisionKind = typeof RevisionKind.Type

/** One revision: the whole body at a point in time. The history stores text only, no CRDT delta. */
export const PageRevision = Schema.Struct({
  rev: Count,
  at: Millis,
  author: Schema.String,
  kind: RevisionKind,
  text: Schema.String,
})
export type PageRevision = typeof PageRevision.Type

/** A page and its revisions, newest first. */
export const PageHistory = Schema.Struct({ page: PageSummary, revisions: Schema.Array(PageRevision) })
export type PageHistory = typeof PageHistory.Type

/** How a pinned page reaches a thread's agent: `index` a title, a path and a revision; `inline` that plus its text. */
export const PinMode = Schema.Literals(['index', 'inline'])
export type PinMode = typeof PinMode.Type

/** One page pinned into one thread's instructions. */
export const SpacePin = Schema.Struct({
  thread: Reference,
  page: PageSummary,
  mode: PinMode,
  /** The participant id that pinned it. */
  pinnedBy: Schema.String,
  at: Millis,
})
export type SpacePin = typeof SpacePin.Type

/** One search hit: the page, how many term hits scored it, and a snippet of the body around the first match. */
export const SearchHit = Schema.Struct({ page: PageSummary, score: Count, snippet: Schema.String })
export type SearchHit = typeof SearchHit.Type

/** What a page's media is stored as: an artifact id and the Markdown that points at it. */
export const SpaceMedia = Schema.Struct({
  id: Schema.String,
  uri: Schema.String,
  mediaType: Schema.String,
  size: Count,
  name: Schema.NullOr(Schema.String),
  /** `![alt](artifact:sha256:…)`, the line a page body carries. */
  markdown: Schema.String,
})
export type SpaceMedia = typeof SpaceMedia.Type

/** What happened to a space, for `spaces.watch`: an identity and a kind, never the text. */
export const SpaceChangeKind = Schema.Literals(['created', 'moved', 'renamed', 'removed', 'media'])
export type SpaceChangeKind = typeof SpaceChangeKind.Type

export const SpaceChange = Schema.Struct({
  spaceId: Schema.String,
  /** The page the change was about, or null when it was the space itself (created, deleted). */
  pageId: Schema.NullOr(Schema.String),
  kind: SpaceChangeKind,
  at: Millis,
})
export type SpaceChange = typeof SpaceChange.Type

/** Characters a search hit's snippet carries at most. */
export const searchSnippetChars = 200

export class SpaceNotFound extends Schema.TaggedError<SpaceNotFound>()('SpaceNotFound', {
  space: Schema.String,
  hint: Schema.String,
}) {}

export class PageNotFound extends Schema.TaggedError<PageNotFound>()('PageNotFound', {
  page: Schema.String,
  hint: Schema.String,
}) {}

/** A whole-body write read one version and the page moved since: the text is unchanged and the caller re-reads. */
export class PageChangedSinceRead extends Schema.TaggedError<PageChangedSinceRead>()('PageChangedSinceRead', {
  page: Schema.String,
  expected: Count,
  actual: Count,
  hint: Schema.String,
}) {}

/** A patch anchor matched zero or several times; no edit of the call was applied. */
export class PatchAnchorFailed extends Schema.TaggedError<PatchAnchorFailed>()('PatchAnchorFailed', {
  find: Schema.String,
  matches: Count,
  hint: Schema.String,
}) {}

/** An append named a heading the page does not have; the page is unchanged. */
export class AppendTargetNotFound extends Schema.TaggedError<AppendTargetNotFound>()('AppendTargetNotFound', {
  under: Schema.String,
  /** The page's headings, so the caller can pick one without another read. */
  headings: Schema.Array(Schema.String),
  hint: Schema.String,
}) {}

/** The page's newest revision is older than the one a restore named (a retention bound removed it). */
export class RevisionNotFound extends Schema.TaggedError<RevisionNotFound>()('RevisionNotFound', {
  page: Schema.String,
  rev: Count,
  hint: Schema.String,
}) {}

/** The installation holds its maximum pages. */
export class PageLimitReached extends Schema.TaggedError<PageLimitReached>()('PageLimitReached', {
  pages: Count,
  limit: Count,
  hint: Schema.String,
}) {}

/** The plugin a body operation needs is not loaded; the tree operations keep working. */
export class SpacesDependencyMissing extends Schema.TaggedError<SpacesDependencyMissing>()('SpacesDependencyMissing', {
  plugin: Schema.String,
  hint: Schema.String,
}) {}

export class SpacesStorageFailure extends Schema.TaggedError<SpacesStorageFailure>()('SpacesStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class SpacesInputInvalid extends Schema.TaggedError<SpacesInputInvalid>()('SpacesInputInvalid', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const NotFound = Schema.Union([SpaceNotFound, PageNotFound])
const Storage = Schema.Union([SpacesStorageFailure, SpacesInputInvalid])
const Body = Schema.Union([SpacesDependencyMissing, SpacesStorageFailure])

export const spacesCreate = defineOperation({
  id: 'spaces.create',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Create a space: a titled tree of Markdown pages scoped to a thread, a project or the team. The slug (its path segment) comes from the title and is made unique. Runs only when the person asked. Returns the space; add pages with `spaces_page_create`.',
  input: Schema.Struct({ title: Title, scope: SpaceScope }),
  output: Schema.Struct({ space: SpaceSummary }),
  error: Storage,
})

export const spacesList = defineOperation({
  id: 'spaces.list',
  kind: 'query',
  exposure: ['default'],
  description: 'List spaces, newest first, without their pages or bodies. `scope` keeps the spaces of one thread, project or the team. Read-only.',
  input: Schema.Struct({ scope: Schema.optionalKey(SpaceScope) }),
  output: Schema.Struct({ spaces: Schema.Array(SpaceSummary) }),
  error: SpacesStorageFailure,
})

export const spacesGet = defineOperation({
  id: 'spaces.get',
  kind: 'query',
  exposure: ['default'],
  description: 'Read one space and its whole page tree, each page with its path, without any body. Use `spaces_page_read` for a body. Read-only.',
  input: Schema.Struct({ space: SpaceAddress }),
  output: Schema.Struct({ space: SpaceSummary, pages: Schema.Array(PageSummary) }),
  error: Schema.Union([SpaceNotFound, SpacesStorageFailure]),
})

export const spacesRemove = defineOperation({
  id: 'spaces.remove',
  kind: 'mutation',
  asksAs: 'deletes a space for good',
  exposure: ['admin'],
  description:
    'Delete a space, every page under it and their bodies. Runs only when the person asked. Irreversible: `confirm: true` is required. A failed read aborts the whole removal instead of deleting part of it.',
  input: Schema.Struct({ space: SpaceAddress, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ removed: SpaceSummary, pages: Count }),
  error: Schema.Union([SpaceNotFound, SpacesDependencyMissing, SpacesStorageFailure]),
})

export const spacesPageCreate = defineOperation({
  id: 'spaces.page.create',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Create a page under a space, or under `parent` (a page path), with an optional starting Markdown text. Runs only when the person asked. The slug is derived from the title and made unique among its siblings. Returns the page, its path and its body at the first revision.',
  input: Schema.Struct({
    space: SpaceAddress,
    title: Title,
    parent: Schema.optionalKey(PageAddress),
    text: Schema.optionalKey(PageText),
  }),
  output: PageView,
  error: Schema.Union([NotFound, Body, PageLimitReached]),
})

export const spacesPageRead = defineOperation({
  id: 'spaces.page.read',
  kind: 'query',
  exposure: ['default'],
  description:
    'Read one page by path (`launch/plan`) or uuid: its metadata, its whole Markdown body, the `version` a whole-body write must pass as `baseVersion`, and the newest revision. `maxChars` returns a prefix and sets `truncated`. Read-only.',
  input: Schema.Struct({
    page: PageAddress,
    maxChars: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  }),
  output: PageView,
  error: Schema.Union([NotFound, Body]),
})

export const spacesPageWrite = defineOperation({
  id: 'spaces.page.write',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Replace the whole body of a page. Runs only when the person asked. Pass the `version` from `spaces_page_read` as `baseVersion`: when the page moved since (another edit, a person typing), the call fails `PageChangedSinceRead` and nothing changes, so a whole-body write never silently overwrites someone. Returns the body after the edit.',
  input: Schema.Struct({ page: PageAddress, text: PageText, baseVersion: Count }),
  output: PageView,
  error: Schema.Union([NotFound, Body, PageChangedSinceRead]),
})

export const spacesPageAppend = defineOperation({
  id: 'spaces.page.append',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Append Markdown to a page without reading it first. Runs only when the person asked. `under` names a heading (any level): the text lands at the end of that section instead of the end of the page. Merges with people typing, so it needs no `baseVersion`. Returns the body after the edit.',
  input: Schema.Struct({ page: PageAddress, text: PageText, under: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200))) }),
  output: PageView,
  error: Schema.Union([NotFound, Body, AppendTargetNotFound]),
})

export const spacesPagePatch = defineOperation({
  id: 'spaces.page.patch',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Replace exact text fragments in a page body without replacing the whole body. Runs only when the person asked. Each `find` must match exactly once, or the call fails `PatchAnchorFailed` and no edit of the call is applied: include enough surrounding text to be unambiguous. Merges with people typing. Returns the body after the edits.',
  input: Schema.Struct({
    page: PageAddress,
    edits: Schema.NonEmptyArray(
      Schema.Struct({
        find: PageText.check(Schema.isNonEmpty()),
        replace: PageText,
      }),
    ),
  }),
  output: PageView,
  error: Schema.Union([NotFound, Body, PatchAnchorFailed]),
})

export const spacesPageHistory = defineOperation({
  id: 'spaces.page.history',
  kind: 'query',
  exposure: ['default'],
  description:
    'List a page’s revisions, newest first: one per agent edit, one per human checkpoint (at most every 60 seconds or when the author changes) and one per restore. Each carries its whole text, so a caller can restore any of them. Read-only.',
  input: Schema.Struct({
    page: PageAddress,
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxHistoryLimit }))),
  }),
  output: PageHistory,
  error: Schema.Union([NotFound, Body]),
})

export const spacesPageRestore = defineOperation({
  id: 'spaces.page.restore',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Rewind a page to an earlier revision by applying its text as a new edit, never by rewriting history. Runs only when the person asked. People editing the page at that moment keep their editors in sync: they receive the rewind as a normal update. Returns the restored body and the new revision number.',
  input: Schema.Struct({ page: PageAddress, rev: Count }),
  output: PageView,
  error: Schema.Union([NotFound, Body, RevisionNotFound]),
})

export const spacesPageRemove = defineOperation({
  id: 'spaces.page.remove',
  kind: 'mutation',
  asksAs: 'deletes a page for good',
  exposure: ['admin'],
  description:
    'Delete a page, every page under it and their bodies. Runs only when the person asked. Irreversible: `confirm: true` is required. A failed read aborts the whole removal instead of deleting part of it.',
  input: Schema.Struct({ page: PageAddress, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ removed: PageSummary, pages: Count }),
  error: Schema.Union([NotFound, Body]),
})

export const spacesPageMove = defineOperation({
  id: 'spaces.page.move',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Move a page under another page of the same space, or back to the root when `parent` is omitted. Runs only when the person asked. The path changes; agents holding the old path get `PageNotFound` naming the new siblings. Returns the moved page.',
  input: Schema.Struct({ page: PageAddress, parent: Schema.optionalKey(PageAddress) }),
  output: Schema.Struct({ page: PageSummary }),
  error: Schema.Union([NotFound, SpacesDependencyMissing, SpacesInputInvalid, SpacesStorageFailure]),
})

export const spacesPageRename = defineOperation({
  id: 'spaces.page.rename',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Change a page title. Runs only when the person asked. The slug and path stay as they are, so an address an agent or a person already holds keeps working. Returns the renamed page.',
  input: Schema.Struct({ page: PageAddress, title: Title }),
  output: Schema.Struct({ page: PageSummary }),
  error: Schema.Union([NotFound, SpacesDependencyMissing, SpacesStorageFailure]),
})

/** The media kinds a page takes: a stored artifact, addressed as `artifact:sha256:…` in the Markdown. */
export const spacesMediaPut = defineOperation({
  id: 'spaces.media.put',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Store an image, a video or a file as an artifact and point the page at it. Runs only when the person asked. Exactly one of `path` (read on the server), `url` (fetched by the server) or `base64`. The artifact is pinned and held by the page (`space:<pageId>`), so it lives as long as the page; with `insert: "append"` (the default) the `![alt](artifact:…)` line lands at the end of the body as a normal edit, `"none"` stores the bytes and returns the Markdown for the caller to place. Returns the media, the Markdown and the body after the insert.',
  input: Schema.Struct({
    page: PageAddress,
    path: Schema.optionalKey(Schema.NonEmptyString),
    url: Schema.optionalKey(Schema.NonEmptyString),
    base64: Schema.optionalKey(Schema.NonEmptyString),
    name: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(255)),
    alt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
    insert: Schema.optionalKey(Schema.Literals(['append', 'none'])),
  }),
  output: Schema.Struct({ media: SpaceMedia, page: PageView }),
  error: Schema.Union([NotFound, Body, SpacesInputInvalid, SpacesDependencyMissing]),
})

export const spacesSearch = defineOperation({
  id: 'spaces.search',
  kind: 'query',
  exposure: ['default'],
  description:
    'Search page titles and bodies across the spaces, one space with `space`. Read-only. Every query term must appear in the title or the body; a title hit weighs three times a body hit, and each hit carries a 200-character snippet around its first match.',
  input: Schema.Struct({
    query: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
    space: Schema.optionalKey(SpaceAddress),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxSearchLimit }))),
  }),
  output: Schema.Struct({ hits: Schema.Array(SearchHit) }),
  error: Schema.Union([SpaceNotFound, SpacesStorageFailure]),
})

export const spacesPin = defineOperation({
  id: 'spaces.pin',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Pin a page into a thread\'s instructions, so the agent of that thread starts every turn with it. Runs only when the person asked. `mode: "index"` (the default) gives a title, a path and a revision; `"inline"` also carries the page\'s text as of its last revision. Returns the pin.',
  input: Schema.Struct({ thread: Reference, page: PageAddress, mode: Schema.optionalKey(PinMode) }),
  output: Schema.Struct({ pin: SpacePin }),
  error: Schema.Union([NotFound, Storage]),
})

export const spacesUnpin = defineOperation({
  id: 'spaces.unpin',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Stop pinning a page into a thread. Runs only when the person asked. Returns the pins the thread keeps.',
  input: Schema.Struct({ thread: Reference, page: PageAddress }),
  output: Schema.Struct({ thread: Reference, pins: Schema.Array(SpacePin) }),
  error: Schema.Union([NotFound, Storage]),
})

export const spacesPins = defineOperation({
  id: 'spaces.pins',
  kind: 'query',
  exposure: ['default'],
  description: "The pages a thread pins into its agent's instructions, oldest first, each with its mode. Read-only.",
  input: Schema.Struct({ thread: Reference }),
  output: Schema.Struct({ thread: Reference, pins: Schema.Array(SpacePin) }),
  error: Storage,
})

export const spacesLink = defineOperation({
  id: 'spaces.link',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Record that a thread used a page, optionally naming the message that did. Runs only when the person asked: called once when an agent reads a page into its work, it is what the backlinks in `spaces.page.read` show. Returns the page and its links.',
  input: Schema.Struct({ page: PageAddress, thread: Reference, message: Schema.optionalKey(Reference) }),
  output: Schema.Struct({ page: PageSummary, links: Schema.Array(SpaceLink) }),
  error: Schema.Union([PageNotFound, SpacesStorageFailure]),
})

export const spacesWatch = defineOperation({
  id: 'spaces.watch',
  kind: 'subscription',
  exposure: ['default'],
  description:
    'Follow a space live: one element per change (a page created, moved, renamed or removed, media stored), carrying identities and a kind, never the text. Read-only. Reconnect and read the tree again (`spaces.get`) for the current state; the stream carries no cursor because nothing about a change is replayable.',
  input: Schema.Struct({ space: SpaceAddress }),
  output: SpaceChange,
  error: Schema.Union([SpaceNotFound, SpacesStorageFailure]),
})

/** How members decides a `spaces.*` call: the scope of the space a page or a space id belongs to. */ export const spacesScopeOf = defineOperation({
  id: 'spaces.scopeOf',
  kind: 'query',
  description:
    'Resolve the scope of a space or a page, for a guard that decides a `spaces.*` call on it: the thread or project it belongs to, or neither for a team space. Internal: members calls it, no channel exposes it. Read-only.',
  input: Schema.Struct({ spaceId: Schema.optionalKey(Schema.String), page: Schema.optionalKey(PageAddress) }),
  output: Schema.Struct({ thread: Schema.NullOr(Reference), project: Schema.NullOr(Reference) }),
  error: Schema.Union([NotFound, Storage]),
})

export const operations = [
  spacesCreate,
  spacesList,
  spacesGet,
  spacesRemove,
  spacesPageCreate,
  spacesPageRead,
  spacesPageWrite,
  spacesPageAppend,
  spacesPagePatch,
  spacesPageHistory,
  spacesPageRestore,
  spacesPageRemove,
  spacesPageMove,
  spacesPageRename,
  spacesMediaPut,
  spacesSearch,
  spacesPin,
  spacesUnpin,
  spacesPins,
  spacesLink,
  spacesWatch,
  spacesScopeOf,
]
