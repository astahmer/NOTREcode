import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { Button, MenuTrigger } from '@effect/ui-kit'
import { Menu } from '@notrecode/web-plugin/menu'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { pagePathOpeners } from '@notrecode/web-plugin/path-openers'
import { type DiffFile } from '../contracts.ts'
import { ThreadDiff, reviewsMarkViewed, reviewsThreadDiff } from '../thread-diff.ts'
import { diffColors } from './diff-colors.ts'
import { Effect, Match, Queue, Record, Schema, Stream } from 'effect'
import { classes, inlineError, settingsNote, settingsPanel, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { ThreadId, islandParams } from '@notrecode/web-plugin/island-params'
import { describeError, explainError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { fsReadImage } from '@notrecode/tools-core/contracts'
import { CodeView, type CodeEvent, defaultHighlightMax, readHighlightMax } from '@notrecode/web-plugin/code-view'
import { reanchor, type Placement } from '@notrecode/annotations/anchor'
import { SourceRevision, vcsResolveSource } from '@notrecode/workspace/vcs-source-contracts'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { type Person, ProfilePictures } from '@notrecode/web-plugin/profile-pictures'

/**
 * The Review panel (`plans/work/ui-parity.md`, redesigned in r54 after GitHub's "Files changed", Graphite, Linear's
 * reviews and VS Code's SCM view): one thread's whole change set — `reviews.threadDiff` against the base its workspace
 * branched from — as a filterable file tree (names only, folders compacted, a status letter and GitHub's five-square
 * diffstat per file) beside every file stacked in one scroll lane. Each file has a sticky head (fold, path, counts,
 * open, its plugins' menu, Comment, Viewed) over its base and head drawn by the one code renderer the code viewer draws
 * with (`@notrecode/web-plugin/code-view`, golden rule 15): unified or split, unchanged runs folded into bars that open,
 * coloured off the page's thread. The texts are the workspace's `vcs.file` at the pinned base and head
 * (`vcs.resolveSource`); without them the file is drawn from its hunks alone, its unchanged lines blank. Viewed folds a
 * file and moves on to the next one.
 *
 * Keys, scoped to the panel (the section handles the keydown of anything focused inside it): `j`/`k` the next and
 * previous file, `n`/`p` (or `N`) the next and previous change in the current file, `c` a comment on the line last
 * clicked, `v` Viewed, `/` the filter. A file key moves the pane's own scroll lane (`RevealFile`), never the window and
 * never the focus. The panel's presentation (filter, folds, layout, current file) is its own model, so two Review panels
 * never share it (Writing plugins rule 7).
 *
 * A changed image is drawn before and after with the size of each: after is the workspace's file, before the same read
 * (`fs.readImage`) at the pinned base commit.
 *
 * A comment is an annotation draft on the file's line (`annotations.add`, called by id so the annotations plugin stays
 * optional), anchored by the revision it was read at and a hash of the line: after a rewrite it follows its line, and
 * shows as Outdated when the line is gone. It joins the same draft list the Files panel's comments and the timeline's
 * annotations do, sent with the person's next message. Who comments is read from `threads.access` (multiplayer M14): a
 * person without `comment` (a viewer), like a server without annotations, gets no comment input. The people's
 * discussions on the workspace's lines (comments, M15) read under each file's code for anyone who reads the thread.
 */

/** The side a comment anchors on: `old` for a deleted line, `new` for anything else. */
const Side = Schema.Literals(['new', 'old'])
type Side = typeof Side.Type

/** The comment input the model holds open: one line of one file, so two lines never share an editor. */
const Editor = Schema.Struct({ file: Schema.String, line: Schema.Int, side: Side })
type Editor = typeof Editor.Type

/** A comment waiting on a line of the change set: an annotation draft that names a file (`annotations.list`). */
const LineComment = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  startLine: Schema.Int,
  side: Side,
  comment: Schema.String,
  /** The hash of the line's text when it was written (`@notrecode/annotations/anchor`); `''` for one kept before anchors. */
  lineHash: Schema.String,
})
type LineComment = typeof LineComment.Type

const DraftsAnswer = Schema.Struct({ annotations: Schema.Array(LineComment) })
/** The change set's pinned base and head (`vcs.resolveSource`): what each file's two texts are read at. */
const Pinned = Schema.Struct({ root: Schema.String, base: Schema.NullOr(SourceRevision), head: SourceRevision })
type Pinned = typeof Pinned.Type

/**
 * One comment of the people's discussions on a line of the workspace (comments, multiplayer M13's `path:line` anchor;
 * M15 posts a commenter's drafts there): who wrote it, whether the line changed since (`outdated`), and whether it replies
 * in a discussion. Only the new side: a line anchor names the file as it reads now. `person` is whose picture the line
 * may show (M37): the author by id and installation, absent for an agent or an author the answer does not place.
 */
const Discussion = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  line: Schema.Int,
  author: Schema.String,
  person: Schema.optionalKey(Schema.Struct({ id: Schema.String, installation: Schema.NullOr(Schema.String) })),
  outdated: Schema.Boolean,
  reply: Schema.Boolean,
  text: Schema.String,
})
type Discussion = typeof Discussion.Type

/** `comments.list`'s answer as the panel reads it, by operation id: the comments plugin stays optional. */
const PeopleComment = Schema.Struct({
  id: Schema.String,
  anchor: Schema.Struct({ kind: Schema.String, id: Schema.String }),
  anchorState: Schema.String,
  parent: Schema.NullOr(Schema.String),
  author: Schema.Struct({
    id: Schema.String,
    name: Schema.NullOr(Schema.String),
    kind: Schema.optionalKey(Schema.String),
    installation: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  text: Schema.String,
  resolvedAt: Schema.NullOr(Schema.Number),
})
const PeopleComments = Schema.Struct({ comments: Schema.Array(PeopleComment) })

/**
 * Whose picture a comment may show: a person the answer places, by id and the installation it came from (none for one
 * of this installation). An agent keeps its name alone, as in the comment card, and an answer without an installation
 * (an older comments plugin) cannot tell a local `lee` from a peer's, so it shows none rather than guess.
 */
const personOf = (author: (typeof PeopleComment.Type)['author']): Person | undefined =>
  author.kind === 'agent' || author.id.startsWith('agent:') || author.id.startsWith('run:') || author.installation === undefined
    ? undefined
    : { id: author.id, installation: author.installation }

/** The open discussions on file lines, oldest first, each reply after its first comment; a resolved one is left out. */
export const discussionsOf = (comments: ReadonlyArray<typeof PeopleComment.Type>): ReadonlyArray<Discussion> => {
  const resolved = new Set(comments.filter(comment => comment.resolvedAt !== null).map(comment => comment.id))
  const roots = comments.filter(comment => comment.parent === null && comment.anchor.kind === 'diffLine' && !resolved.has(comment.id))
  return roots.flatMap(root => {
    const at = root.anchor.id.lastIndexOf(':')
    const line = Number(root.anchor.id.slice(at + 1))
    if (at <= 0 || !Number.isInteger(line)) return []
    const path = root.anchor.id.slice(0, at)
    return [root, ...comments.filter(comment => comment.parent === root.id)].map(comment => {
      const person = personOf(comment.author)
      return {
        id: comment.id,
        path,
        line,
        author: comment.author.name ?? comment.author.id,
        ...(person === undefined ? {} : { person }),
        outdated: root.anchorState === 'outdated',
        reply: comment.parent !== null,
        text: comment.text,
      }
    })
  })
}

/** Whose faces the panel reads: each person the discussions name, once, in the order they wrote. */
const facePeopleOf = (discussions: ReadonlyArray<Discussion>): ReadonlyArray<Person> => [
  ...new Map(discussions.flatMap(entry => (entry.person === undefined ? [] : [[ProfilePictures.keyOf(entry.person), entry.person] as const]))).values(),
]

/**
 * The person's rights on the thread (`threads.access`, multiplayer M14), read by operation id as plain words like the
 * annotations: null while unknown (no members plugin), where nothing is refused and the server stays the one that decides.
 */
const ThreadRights = Schema.NullOr(Schema.Array(Schema.String))
type ThreadRights = typeof ThreadRights.Type
const AccessAnswer = Schema.Struct({ rights: Schema.Array(Schema.String) })
const mayComment = (rights: ThreadRights) => rights === null || rights.includes('comment')
const ReviewsConfig = Schema.Struct({ settings: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Unknown })) })

/** This panel's shareable state: the file tree's filter (`p.reviews.<panel>.q`), so a link opens the same files. */
export const reviewUrl = PanelUrl.make({ plugin: 'reviews', fields: { q: Schema.String }, defaults: { q: '' } })

export const ReviewMessage = UiSchema.TaggedEnum({
  /**
   * The change set and the comments waiting on it; `comments` is null without the annotations plugin: no comment input.
   * `rights` is the person's on the thread (`threads.access`); one without `comment` (a viewer) gets no comment input.
   */
  Loaded: {
    diff: ThreadDiff,
    comments: Schema.NullOr(Schema.Array(LineComment)),
    rights: Schema.optionalKey(ThreadRights),
    /** `reviews.markViewedOnScroll`, read with the change set; absent reads as off. */
    markViewedOnScroll: Schema.optionalKey(Schema.Boolean),
    /** `reviews.filesStartCollapsed`, read with the change set; absent reads as off. */
    startCollapsed: Schema.optionalKey(Schema.Boolean),
    /** `reviews.toolbar`, read with the change set; absent reads as `progress`. */
    toolbar: Schema.optionalKey(Schema.Literals(['progress', 'source'])),
    /** The pinned base and head; null when the workspace cannot name them (the files are drawn from their hunks). */
    pinned: Schema.optionalKey(Schema.NullOr(Pinned)),
    /** The code viewer's `highlightMaxBytes` setting. */
    highlightMax: Schema.optionalKey(Schema.Int),
    /** The people's open discussions on the workspace's lines (comments); absent without the comments plugin. */
    discussions: Schema.optionalKey(Schema.Array(Discussion)),
  },
  /** The panel was opened without its `threadId` param: its one note is the hint that names it. */
  Refused: { hint: Schema.String },
  /** A tree row pressed: that file opens (a viewed one too) and the lane scrolls to its head. */
  SelectedFile: { path: Schema.String },
  ToggledLayout: { layout: Schema.Literals(['unified', 'split']) },
  ToggledWrap: {},
  /** Every file folded or opened at once (the source toolbar's collapse button). */
  FoldedAll: { open: Schema.Boolean },
  /** The source toolbar's whitespace switch. */
  ToggledWhitespace: {},
  /** A page command the source chrome runs (`tab.close`, `layout.command`, `panel.open`). */
  RanCommand: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
  /** `n` moves forward, `p` (or `N`) backward, through the changes of the current file. */
  MovedHunk: { delta: Schema.Int },
  /** `j` the next file the filter keeps, `k` the previous one. */
  MovedFile: { delta: Schema.Int },
  /** A file head's chevron: its body folds or opens. */
  ToggledFold: { path: Schema.String },
  FilteredFiles: { query: Schema.String },
  /** This panel's URL state, as it opened or as Back and Forward left it. */
  ReadUrl: { q: Schema.String },
  /** `/`: the filter takes the focus. */
  FocusedFilter: {},
  Focused: {},
  /** A narrow pane's Files button: the tree shows above the files, or hides. */
  ToggledTree: {},
  /** A folder row of the tree: its files fold away, or show again. */
  ToggledDir: { path: Schema.String },
  /** A file's base and head as `vcs.file` read them at the pinned revisions (null: the file is not on that side). */
  TextsLoaded: { path: Schema.String, hunkHash: Schema.String, base: Schema.NullOr(Schema.String), head: Schema.NullOr(Schema.String) },
  /** They could not be read: the file stays drawn from its hunks. */
  TextsFailed: { path: Schema.String, hunkHash: Schema.String },
  /** A click in a file's code: the line `c` comments on. */
  Placed: { file: Schema.String, side: Side, line: Schema.Int },
  /** `c`, or a file head's Comment: the input opens on the line last clicked in that file, else its first change. */
  AskedComment: { file: Schema.String },
  OpenedEditor: { file: Schema.String, line: Schema.Int, side: Side },
  ClosedEditor: {},
  DraftedComment: { body: Schema.String },
  SubmittedComment: {},
  Commented: {},
  Failed: { message: Schema.String },
  /** Retry after a failed first read. */
  Retried: {},
  /** The discussions' people's profile pictures, by `ProfilePictures.keyOf`: each read's whole answer (M37). */
  Faces: { pictures: Schema.Record(Schema.String, Schema.String) },
  /** The Viewed checkbox (or `v`) flipped one file's mark: drawn at once, written by `MarkViewed`. */
  ToggledViewed: { path: Schema.String },
  MarkedViewed: {},
  /** The mark was not written: the files go back to what they were, and the reason shows. */
  ViewedFailed: { message: Schema.String, paths: Schema.Array(Schema.String), viewed: Schema.Boolean },
  /** A file's end scrolled above the top of its lane: read through, so the setting may mark it viewed. */
  ScrolledPast: { path: Schema.String },
  /** One side of a changed image, as a data URL the panel draws as it is. */
  ImageLoaded: { path: Schema.String, side: Side, src: Schema.String, bytes: Schema.Int },
  /** That side could not be read (too large, gone since the diff): its place says why. */
  ImageFailed: { path: Schema.String, side: Side, message: Schema.String },
  /** A file's ⋯ pressed, or its tree row right-clicked: the plugins' entries for that file open, or close. */
  ToggledFileMenu: { path: Schema.String },
  ClosedFileMenu: {},
  /** A plugin's file entry picked (`MenuItem` on `file`): the page runs its command (no `page.`), filled for the file. */
  PickedFileEntry: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
  /** The file head's open pressed: the page runs the opener a plugin declares for the file (`PathOpener`), at its line. */
  OpenedFile: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
})

/** The parameters this panel reads: the thread whose change set it shows, and optionally one revision of it. */
const ThreadParams = Schema.Struct({ threadId: ThreadId, revision: Schema.optionalKey(Schema.String) })

/** `reviews.threadDiff` and the person's comments on its lines (annotation drafts naming a file). */
export class LoadThreadDiff extends Command.Service<LoadThreadDiff>()('review-island/LoadThreadDiff', {
  args: {},
  success: ReviewMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      // The panel's params are fixed when its host builds this layer: the panel is refused here, not retried later.
      const params = yield* IslandParams

      return () =>
        islandParams(ThreadParams).pipe(
          Effect.provideService(IslandParams, params),
          Effect.flatMap(({ threadId, revision }) =>
            Effect.all(
              [
                client.invoke(reviewsThreadDiff, revision === undefined || revision === '' ? { threadId } : { threadId, revision }),
                // The person's rights first (unknown without the members plugin), and their drafts only when they comment:
                // a viewer's panel asks for none.
                client.invokeById('threads.access', { thread: threadId }, { readOnly: true }).pipe(
                  Effect.flatMap(Schema.decodeUnknownEffect(AccessAnswer)),
                  Effect.map((access): ThreadRights => access.rights),
                  Effect.orElseSucceed((): ThreadRights => null),
                  Effect.flatMap(rights =>
                    mayComment(rights)
                      ? client.invokeById('annotations.list', { threadId }, { readOnly: true }).pipe(
                          Effect.flatMap(Schema.decodeUnknownEffect(DraftsAnswer)),
                          Effect.map(answer => ({ rights, comments: answer.annotations.filter(draft => draft.path !== '') })),
                          Effect.orElseSucceed(() => ({ rights, comments: null })),
                        )
                      : Effect.succeed({ rights, comments: null }),
                  ),
                ),
                // The people's discussions on lines, which everyone who reads the thread reads (a viewer too); none
                // without the comments plugin.
                client.invokeById('comments.list', { thread: threadId }, { readOnly: true }).pipe(
                  Effect.flatMap(Schema.decodeUnknownEffect(PeopleComments)),
                  Effect.map(answer => discussionsOf(answer.comments)),
                  Effect.orElseSucceed((): ReadonlyArray<Discussion> => []),
                ),
                // The panel's own setting; out of reach (no config plugin, a guest) reads as off.
                client.invokeById('config.get', { plugin: 'reviews' }, { readOnly: true }).pipe(
                  Effect.flatMap(Schema.decodeUnknownEffect(ReviewsConfig)),
                  Effect.map(read => ({
                    markViewedOnScroll: read.settings.some(setting => setting.key === 'reviews.markViewedOnScroll' && setting.value === true),
                    startCollapsed: read.settings.some(setting => setting.key === 'reviews.filesStartCollapsed' && setting.value === true),
                    toolbar: read.settings.some(setting => setting.key === 'reviews.toolbar' && setting.value === 'source') ? ('source' as const) : ('progress' as const),
                  })),
                  Effect.orElseSucceed(() => ({ markViewedOnScroll: false, startCollapsed: false, toolbar: 'progress' as const })),
                ),
                // The revisions the texts are read at; without the workspace's `vcs.*` the files are drawn from their hunks.
                client
                  .invoke(vcsResolveSource, {
                    source:
                      revision === undefined || revision === '' ? { _tag: 'ChangeSet', thread: threadId } : { _tag: 'Revision', thread: threadId, revision },
                  })
                  .pipe(
                    Effect.map(resolved => ({ root: resolved.root, base: resolved.base, head: resolved.head })),
                    Effect.orElseSucceed(() => null),
                  ),
                readHighlightMax.pipe(Effect.provideService(KernelClient, client)),
              ],
              { concurrency: 'unbounded' },
            ).pipe(
              Effect.match({
                onSuccess: ([diff, { rights, comments }, discussions, { markViewedOnScroll, startCollapsed, toolbar }, pinned, highlightMax]) =>
                  ReviewMessage.Loaded({ diff, comments, rights, markViewedOnScroll, startCollapsed, toolbar, pinned, highlightMax, discussions }),
                onFailure: error => ReviewMessage.Failed({ message: describeError(error) }),
              }),
            ),
          ),
          Effect.catchTag('notrecode/web/IslandParamsInvalid', error => Effect.succeed(ReviewMessage.Refused({ hint: error.hint }))),
        )
    }),
  )
}

/** A line comment: an annotation draft quoting the line (`annotations.add`), sent with the person's next message. */
export class Comment extends Command.Service<Comment>()('review-island/Comment', {
  args: {
    threadId: Schema.String,
    file: Schema.String,
    line: Schema.Int,
    side: Side,
    text: Schema.String,
    body: Schema.String,
    /** The revision the line was read at: a jj change id, or a git commit id; `''` when the base and head are unknown. */
    revision: Schema.String,
  },
  success: ReviewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: {
        readonly threadId: string
        readonly file: string
        readonly line: number
        readonly side: Side
        readonly text: string
        readonly body: string
        readonly revision: string
      }) =>
        client
          .invokeById('annotations.add', {
            threadId: input.threadId,
            text: input.text,
            comment: input.body,
            path: input.file,
            startLine: input.line,
            side: input.side,
            ...(input.revision === '' ? {} : { revision: input.revision }),
          })
          .pipe(Effect.match({ onSuccess: () => ReviewMessage.Commented(), onFailure: error => ReviewMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

/**
 * `fs.readImage` in the thread's workspace: one side of a changed image, drawn instead of a binary placeholder as GitHub's
 * image diff does. The new side is the file as the agent left it, the old one the file as the base commit held it. Both
 * are the tools plugin's one read, so both refuse what it always refuses (paths outside the workspace, other types, files
 * over its size limit).
 */
export class LoadImage extends Command.Service<LoadImage>()('review-island/LoadImage', {
  args: {
    threadId: Schema.String,
    /** The changed file the picture is drawn in. */
    path: Schema.String,
    side: Side,
    /** Where that side is read: a renamed file's old side is at its old path. */
    from: Schema.String,
    /** The commit it is read at; `''` reads the workspace's file. */
    revision: Schema.String,
  },
  success: ReviewMessage,
  mode: 'switch',
  // A newer read of one picture replaces the older one; it never stops the other pictures' reads.
  group: ['path', 'side'],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({
        threadId,
        path,
        side,
        from,
        revision,
      }: {
        readonly threadId: string
        readonly path: string
        readonly side: Side
        readonly from: string
        readonly revision: string
      }) =>
        client.invoke(fsReadImage, { path: from, thread: threadId, ...(revision === '' ? {} : { revision }) }).pipe(
          Effect.match({
            onSuccess: image => ReviewMessage.ImageLoaded({ path, side, src: `data:${image.mediaType};base64,${image.base64}`, bytes: image.bytes }),
            onFailure: error => ReviewMessage.ImageFailed({ path, side, message: explainError(error).card }),
          }),
        )
    }),
  )
}

/** A file to mark: its path and the version of its change the reviewer saw. */
const ViewedTarget = Schema.Struct({ path: Schema.String, hunkHash: Schema.String })

/** `reviews.markViewed`: the Viewed mark of files at the version shown; the panel drew the flip already. */
export class MarkViewed extends Command.Service<MarkViewed>()('review-island/MarkViewed', {
  args: { threadId: Schema.String, files: Schema.Array(ViewedTarget), viewed: Schema.Boolean },
  success: ReviewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly threadId: string; readonly files: ReadonlyArray<typeof ViewedTarget.Type>; readonly viewed: boolean }) =>
        client.invoke(reviewsMarkViewed, { threadId: input.threadId, files: input.files, viewed: input.viewed }).pipe(
          Effect.match({
            onSuccess: () => ReviewMessage.MarkedViewed(),
            onFailure: error => ReviewMessage.ViewedFailed({ message: describeError(error), paths: input.files.map(file => file.path), viewed: !input.viewed }),
          }),
        )
    }),
  )
}

const FileAnswer = Schema.Struct({ text: Schema.String, binary: Schema.Boolean, truncated: Schema.Boolean })

const TextArgs = {
  root: Schema.String,
  path: Schema.String,
  hunkHash: Schema.String,
  basePath: Schema.NullOr(Schema.String),
  baseRevision: Schema.NullOr(Schema.String),
  headRevision: Schema.NullOr(Schema.String),
}

/**
 * `vcs.file` at the pinned base and head, called by id: a file's two whole texts, which the code renderer folds to its
 * changes. A side the file is not on (an added file's base) reads as null; a binary or cut text is not drawn as code.
 */
export class LoadTexts extends Command.Service<LoadTexts>()('review-island/LoadTexts', { args: TextArgs, success: ReviewMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const read = (root: string, revision: string | null, path: string | null) =>
        revision === null || path === null
          ? Effect.succeed(null)
          : client.invokeById('vcs.file', { root, revision, path }, { readOnly: true }).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(FileAnswer)),
              Effect.flatMap(answer => (answer.binary || answer.truncated ? Effect.fail('not text') : Effect.succeed(answer.text))),
            )

      return (input: Schema.Struct<typeof TextArgs>['Type']) =>
        Effect.all([read(input.root, input.baseRevision, input.basePath), read(input.root, input.headRevision, input.path)], { concurrency: 2 }).pipe(
          Effect.match({
            onSuccess: ([base, head]) => ReviewMessage.TextsLoaded({ path: input.path, hunkHash: input.hunkHash, base, head }),
            onFailure: () => ReviewMessage.TextsFailed({ path: input.path, hunkHash: input.hunkHash }),
          }),
        )
    }),
  )
}

/** A tree row: VS Code's SCM row, 28 px (44 on a phone), its selection carried by the fill. */
const treeRowBase = {
  display: 'flex',
  alignItems: 'center',
  gap: 0.75,
  width: '100%',
  minWidth: 0,
  minHeight: '28px',
  paddingInline: 0.75,
  border: 0,
  borderRadius: 'sm',
  backgroundColor: 'transparent',
  color: 'fg',
  fontFamily: 'sans',
  fontSize: 'sm',
  textAlign: 'left',
  cursor: 'pointer',
  phone: { minHeight: 'tap' },
  _hover: { backgroundColor: 'bg-hover' },
  _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
} as const

/**
 * Viewed is a plain checkbox with its label, GitHub's file header: no frame of its own inside the head. A narrow pane
 * keeps the box alone in a 44 px target; the word stays its accessible name.
 */
const viewedBase = {
  display: 'inline-flex',
  flex: 'none',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 0.75,
  minHeight: '28px',
  paddingInline: 0.5,
  borderRadius: 'sm',
  color: 'fg-muted',
  fontFamily: 'sans',
  fontSize: 'xs',
  cursor: 'pointer',
  phone: { minHeight: 'tap' },
  _hover: { backgroundColor: 'bg-hover' },
  '@container review-pane (max-width: 720px)': {
    minWidth: 'tap',
    minHeight: 'tap',
    '& > [data-viewed-word]': { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' },
  },
} as const

/**
 * The summary bar's height: it sticks at the top of the lane, and each file's head and the tree stick right under it
 * (GitHub's Files changed: the review bar, then the file you are in).
 */
const summaryHeight = '44px'

const fileHeadBase = {
  position: 'sticky',
  top: summaryHeight,
  zIndex: 2,
  display: 'flex',
  alignItems: 'center',
  gap: 1,
  minWidth: 0,
  minHeight: '40px',
  paddingInline: 1,
  backgroundColor: 'bg-sidebar',
  borderRadius: 'md',
  phone: { minHeight: '48px', gap: 0.5, paddingInline: 0.5 },
  // A narrow pane reads the head on two rows (GitHub's phone file header): the name first, then the size and actions.
  '@container review-pane (max-width: 720px)': {
    flexWrap: 'wrap',
    rowGap: 0,
    '& > [data-head-path]': { flex: '1 1 calc(100% - 96px)' },
    '& > [data-head-row2]': { order: 1 },
    '& > [data-head-counts]': { order: 1, flex: '1 1 auto' },
  },
} as const

/**
 * The panel reads its own width, never the window's: a dock pane is 360 px wide inside a 1280 px window. The section is a
 * query container, and every `@container review-pane` rule answers the pane the review is docked in.
 */
const styles = {
  panel: css.class({
    containerType: 'inline-size',
    containerName: 'review-pane',
    minWidth: 0,
    // The source toolbar is the panel's whole head: no gap or top inset above its tab row, toolbar and file list.
    '&[data-review-toolbar="source"]': { gap: 0, paddingTop: 0 },
  }),
  summary: css.class({
    position: 'sticky',
    top: 0,
    zIndex: 3,
    display: 'flex',
    flexWrap: 'nowrap',
    alignItems: 'center',
    gap: 1.5,
    height: summaryHeight,
    paddingInline: 1,
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    backgroundColor: 'bg',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    color: 'fg-muted',
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
  }),
  // `reviews.toolbar: source`: t3code's diff panel names itself in one tab over the row that names what is compared.
  sourceTabs: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '40px',
    paddingInline: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  sourceTabsEnd: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.25, marginLeft: 'auto' }),
  toolbar: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.25, flex: 'none' }),
  toolButton: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[aria-pressed="true"]': { backgroundColor: 'bg-active', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    phone: { width: '26px', height: '28px' },
  }),
  toolIcon: css.class({ width: '15px', height: '15px' }),
  sourceTab: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    paddingBlock: 0.5,
    paddingInline: 1,
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg',
    fontSize: 'sm',
    fontWeight: 'medium',
  }),
  sourceToggle: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '28px',
    paddingInline: 1,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    _hover: { backgroundColor: 'bg-hover' },
    color: 'fg',
    fontSize: 'sm',
    fontWeight: 'medium',
    cursor: 'pointer',
    // t3code's `Changes ▾` keeps its chevron down, open or not: it reads as a menu, not a fold.
    '&[aria-expanded] > span[aria-hidden]': { transform: 'none' },
  }),
  summaryEnd: css.class({ display: 'flex', alignItems: 'center', gap: 1, marginLeft: 'auto' }),
  count: css.class({ color: 'fg', fontWeight: 'medium', '@container review-pane (max-width: 720px)': { display: 'none' } }),
  // Flat like the bar it sits in: a ghost button, no frame of its own.
  treeToggle: css.class({
    display: 'none',
    alignItems: 'center',
    gap: 0.75,
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    _hover: { backgroundColor: 'bg-hover' },
    color: 'fg',
    fontSize: 'sm',
    cursor: 'pointer',
    phone: { minHeight: 'tap' },
    '@container review-pane (max-width: 720px)': { display: 'inline-flex' },
  }),
  progress: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75 }),
  track: css.class({ position: 'relative', width: '64px', height: '4px', borderRadius: 'full', backgroundColor: 'border', overflow: 'hidden' }),
  trackFill: css.class({ position: 'absolute', insetBlock: 0, left: 0, borderRadius: 'full', backgroundColor: 'success' }),
  // The diff's two inks come from `diffColors` (one home with the header's diff chip); these add only the type.
  added: css.class({ fontFamily: 'mono', fontSize: 'xs' }),
  removed: css.class({ fontFamily: 'mono', fontSize: 'xs' }),
  /** A summary detail that gives way first when the pane narrows, so the bar keeps one line. */
  aside: css.class({ color: 'fg-subtle', fontSize: 'xs', '@container review-pane (max-width: 720px)': { display: 'none' } }),
  subtle: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  blocks: css.class({ display: 'inline-flex', flex: 'none', gap: 'px' }),
  blockAdd: css.class({ width: '7px', height: '7px', borderRadius: 'xs', backgroundColor: 'success' }),
  blockDel: css.class({ width: '7px', height: '7px', borderRadius: 'xs', backgroundColor: 'danger' }),
  blockNone: css.class({ width: '7px', height: '7px', borderRadius: 'xs', backgroundColor: 'border-strong' }),
  layouts: css.class({ display: 'flex', flex: 'none', gap: 0.5, phone: { display: 'none' } }),
  /** A phone has no Wrap button unless the floating look shows it: its long lines scroll sideways inside the code view. */
  wrap: css.class({ phone: { display: 'none' } }),
  layout: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    gap: 2,
    alignItems: 'start',
    minWidth: 0,
    '@container review-pane (min-width: 721px)': { gridTemplateColumns: 'minmax(200px, 260px) minmax(0, 1fr)' },
    '[data-review-toolbar="source"] &': { gap: 0 },
  }),
  side: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    '@container review-pane (min-width: 721px)': { position: 'sticky', top: summaryHeight, maxHeight: `calc(100vh - ${summaryHeight})`, overflowY: 'auto' },
  }),
  sideClosed: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    '@container review-pane (min-width: 721px)': { position: 'sticky', top: summaryHeight, maxHeight: `calc(100vh - ${summaryHeight})`, overflowY: 'auto' },
    '@container review-pane (max-width: 720px)': { display: 'none' },
  }),
  filter: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '28px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'sm',
    phone: { minHeight: 'tap', fontSize: 'md' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-1px' },
  }),
  tree: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, minWidth: 0, listStyle: 'none' }),
  // GitHub's tree: each level one step in, with a 1 px guide down its side.
  treeIn: css.class({
    display: 'flex',
    flexDirection: 'column',
    margin: 0,
    marginLeft: 1.5,
    padding: 0,
    paddingLeft: 0.75,
    minWidth: 0,
    listStyle: 'none',
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
  }),
  folder: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  folderRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    width: '100%',
    minHeight: '28px',
    paddingInline: 0.5,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    phone: { minHeight: 'tap' },
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  icon: css.class({ flex: 'none', width: '14px', height: '14px', color: 'fg-subtle' }),
  treeItem: css.class({ display: 'flex', minWidth: 0 }),
  treeRow: css.class(treeRowBase),
  treeRowOn: css.class(treeRowBase, { backgroundColor: 'bg-muted' }),
  name: css.class({ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  nameViewed: css.class({ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'fg-subtle' }),
  status: css.class({ flex: 'none', width: '12px', fontFamily: 'mono', fontSize: 'xs', fontWeight: 'semibold', textAlign: 'center' }),
  statusIcon: css.class({ flex: 'none', width: '14px', height: '14px' }),
  statusAdded: css.class({ color: 'success-ink' }),
  // t3code's list marks a modified file in blue, as VS Code's Changes view does; the GitHub toolbar keeps its amber.
  statusModified: css.class({ color: 'warning-ink', '[data-review-toolbar="source"] &': { color: 'info-ink' } }),
  statusDeleted: css.class({ color: 'danger-ink' }),
  statusRenamed: css.class({ color: 'accent-ink' }),
  check: css.class({ flex: 'none', width: '12px', height: '12px', color: 'success-ink' }),
  files: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, minWidth: 0, '[data-review-toolbar="source"] &': { gap: 0 } }),
  fileBox: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    // The source toolbar's list (VS Code's Changes view): plain rows, no card around each file.
    '[data-review-toolbar="source"] &': { borderWidth: 0 },
  }),
  fileHead: css.class(fileHeadBase, {
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    borderBottomLeftRadius: 0,
    borderBottomRightRadius: 0,
  }),
  fileHeadFolded: css.class(fileHeadBase),
  fold: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    phone: { width: 'tap', height: 'tap' },
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  }),
  foldIcon: css.class({
    width: '14px',
    height: '14px',
    transition: 'transform 120ms ease-out',
    '[aria-expanded="false"] > &': { transform: 'rotate(-90deg)' },
  }),
  // The directory gives way first: a narrow head cuts it, never the file's name.
  // The path keeps to its box: a name longer than the room left is cut with an ellipsis (the folder first, then the
  // name), never drawn on over the open button beside it, as it was on a 390 px phone.
  headPath: css.class({ display: 'flex', flex: '1 1 auto', minWidth: 0, overflow: 'hidden', fontFamily: 'mono', fontSize: 'xs', whiteSpace: 'nowrap' }),
  /** The source list's paths: sans, like t3code's file rows and VS Code's Changes view. */
  headPathSans: css.class({ fontFamily: 'sans' }),
  // t3code reads the whole path in one ink and weight, folder and name alike.
  headDirSource: css.class({ '[data-review-toolbar="source"] &': { color: 'fg' } }),
  headNameSource: css.class({ '[data-review-toolbar="source"] &': { fontWeight: 'normal' } }),
  headDir: css.class({ flex: '0 100 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', color: 'fg-muted' }),
  headName: css.class({ flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', color: 'fg', fontWeight: 'semibold' }),
  /** The source toolbar's row: fold, status, path, then the counts at the end, on one line at every width. */
  headCompact: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, minHeight: '32px', paddingInline: 1, phone: { minHeight: 'tap' } }),
  headCounts: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    gap: 0.75,
    // A phone keeps the +/− counts and leaves the five squares to the summary bar: the name needs the room.
    phone: { '& > [data-blocks]': { display: 'none' } },
  }),
  viewed: css.class(viewedBase),
  viewedOn: css.class(viewedBase, { color: 'fg' }),
  more: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    phone: { width: 'tap', height: 'tap' },
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  }),
  menuPositioner: css.class({
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    overflow: 'visible',
    zIndex: 30,
    '&:not([style*="--anchor-width"])': { opacity: 0, pointerEvents: 'none' },
  }),
  menuPopup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 'px',
    minWidth: '200px',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
  }),
  menuEntry: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    minHeight: '32px',
    paddingInline: 1.25,
    borderRadius: 'md',
    fontFamily: 'sans',
    fontSize: 'sm',
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    phone: { minHeight: 'tap' },
  }),
  menuLabel: css.class({ flex: 1, minWidth: 0 }),
  fileBody: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'code',
    phone: { fontSize: 'sm' },
  }),
  /** The code renderer's box: it sizes to its lines, the lane scrolls. */
  code: css.class({ minWidth: 0, backgroundColor: 'bg-code' }),
  note: css.class({ margin: 0, paddingBlock: 1, paddingInline: 1.25, color: 'fg-muted', fontFamily: 'sans', fontSize: 'sm' }),
  editor: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 1,
    marginBlock: 0.5,
    marginInline: 1,
    paddingBlock: 0.75,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    fontFamily: 'sans',
  }),
  input: css.class({
    flex: '1 1 160px',
    minWidth: 0,
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'sm',
    phone: { minHeight: 'tap' },
  }),
  editorActions: css.class({ display: 'flex', flex: 'none', alignItems: 'center', gap: 1 }),
  comment: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    marginBlock: 0.5,
    marginInline: 1,
    paddingBlock: 0.75,
    paddingInline: 1,
    backgroundColor: 'bg-raised',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    fontFamily: 'sans',
    fontSize: 'xs',
  }),
  commentHead: css.class({ color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  discussionHead: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  author: css.class({ fontWeight: 'medium', color: 'fg', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }),
  // A reply sits in under the comment it answers (the comments popover's replies).
  reply: css.class({ marginInlineStart: '24px' }),
  outdated: css.class({ color: 'warning-ink', fontWeight: 'medium' }),
  commentBody: css.class({ margin: 0, color: 'fg', fontSize: 'sm', overflowWrap: 'anywhere' }),
  // Before and after side by side, one above the other in a pane too narrow for both (a phone).
  images: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    alignItems: 'start',
    gap: 1.25,
    padding: 1.25,
    '@container review-pane (min-width: 480px)': { '&[data-review-images="pair"]': { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' } },
  }),
  imageFrame: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 0.5, minWidth: 0, margin: 0 }),
  imageNote: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  image: css.class({
    display: 'block',
    maxWidth: '100%',
    maxHeight: '70vh',
    height: 'auto',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    backgroundImage: 'repeating-conic-gradient(var(--notre-color-bg-hover) 0% 25%, transparent 0% 50%)',
    backgroundSize: '16px 16px',
  }),
  imageMeta: css.class({ color: 'fg-subtle', fontFamily: 'mono', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
}

/** The letter a reviewer scans by, per file status (VS Code's SCM decorations). */
const letter = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R' } satisfies Record.ReadonlyRecord<DiffFile['status'], string>
const statusStyle = {
  added: styles.statusAdded,
  modified: styles.statusModified,
  deleted: styles.statusDeleted,
  renamed: styles.statusRenamed,
} satisfies Record.ReadonlyRecord<DiffFile['status'], string>
/** The square status glyph each file status wears under `reviews.toolbar: source`. */
const statusIconMasks = {
  added: iconMasks.statusAdded,
  modified: iconMasks.statusModified,
  deleted: iconMasks.statusDeleted,
  renamed: iconMasks.statusRenamed,
} satisfies Record.ReadonlyRecord<DiffFile['status'], string>

/** One side of a changed image; `version` is the commit it stands for, so a newer change set reads it again. */
const Image = Schema.Struct({ version: Schema.String, src: Schema.String, bytes: Schema.Int, error: Schema.String })
type Image = typeof Image.Type
/** A file's two texts as read for the hunks of `hunkHash`: a newer change set reads them again. */
const Texts = Schema.Struct({
  hunkHash: Schema.String,
  state: Schema.Literals(['reading', 'read', 'failed']),
  base: Schema.NullOr(Schema.String),
  head: Schema.NullOr(Schema.String),
})
type Texts = typeof Texts.Type

const Chunk = Schema.Struct({ count: Schema.Int, delta: Schema.Int })

const ReviewModel = Schema.Struct({
  threadId: Schema.String,
  diff: Schema.NullOr(ThreadDiff),
  /** The file the keys act on; `''` until the first read lands. */
  file: Schema.String,
  layout: Schema.Literals(['unified', 'split']),
  wrap: Schema.Boolean,
  /** How many times a key or a tree row moved to a file: the reveal follows it, so a reload never scrolls a lane. */
  reveal: Schema.Int,
  /** Each file's `n`/`p` presses, which its code renderer follows; a counter, so a redraw never moves the place. */
  chunks: Schema.Record(Schema.String, Chunk),
  /** The line last clicked in a file's code: `c` comments on it. */
  place: Schema.NullOr(Editor),
  editing: Schema.NullOr(Editor),
  draft: Schema.String,
  note: Schema.String,
  error: Schema.String,
  busy: Schema.Boolean,
  /** The sides of the changed images read so far, by `imageKey`; `src` is `''` while the first read is out. */
  images: Schema.Record(Schema.String, Image),
  /** The file whose menu is open; `''` for none. */
  menu: Schema.String,
  /** The person's comments on the change set's lines; null without the annotations plugin (no comment input then). */
  comments: Schema.NullOr(Schema.Array(LineComment)),
  /** The people's discussions on the workspace's lines (M15), read with the change set. */
  discussions: Schema.Array(Discussion),
  /** Their authors' profile pictures from the last read, by `ProfilePictures.keyOf`; an author without one shows the name alone. */
  faces: Schema.Record(Schema.String, Schema.String),
  /** The tree's filter, matched against each path. */
  filter: Schema.String,
  /** Files folded or opened by hand, by path; any other file is open unless it is viewed. */
  fold: Schema.Record(Schema.String, Schema.Boolean),
  /** A narrow pane's tree, shown over the files. */
  treeOpen: Schema.Boolean,
  /** The tree's folded folders, by path. */
  dirs: Schema.Array(Schema.String),
  /** The change set's pinned base and head; null when unknown (each file is drawn from its hunks). */
  pinned: Schema.NullOr(Pinned),
  /** Each open file's two texts, by path. */
  texts: Schema.Record(Schema.String, Texts),
  /** Files over this many bytes stay plain text (`code-viewer.highlightMaxBytes`). */
  highlightMax: Schema.Int,
  /** `reviews.markViewedOnScroll`: a file whose end scrolls past the top is marked viewed (GitHub's "viewed" by reading). */
  markViewedOnScroll: Schema.Boolean,
  /** `reviews.filesStartCollapsed`: a file shows its head alone until it is opened by hand (t3code's collapsed diff files). */
  startCollapsed: Schema.Boolean,
  /** `reviews.toolbar`: GitHub's file count and progress, or t3code's tab and `Changes ▾ vs main` row. */
  toolbar: Schema.Literals(['progress', 'source']),
  /** The source toolbar's whitespace switch (kept per panel, like the layout and wrap). */
  whitespace: Schema.Boolean,
})

type ReviewModel = typeof ReviewModel.Type
type FileRow = ThreadDiff['files'][number]
type CommentRow = LineComment

const ReviewDef = Html.component({ name: 'Review', model: ReviewModel, message: ReviewMessage, events: IslandEvents })

/** The filter, which `/` focuses. */
export const FilterField = Html.ref('ReviewFilter', 'input')

/** A directory of the file tree: its subdirectories by name, and the files that sit directly in it. */
interface Folder {
  readonly folders: Map<string, Folder>
  readonly files: Array<FileRow>
}

const emptyFolder = (): Folder => ({ folders: new Map(), files: [] })

/** The tree of one change set, built from the files' paths: `src/lib/app.ts` sits two folders down. */
const folderOf = (files: ReadonlyArray<FileRow>): Folder => {
  const root = emptyFolder()
  for (const file of files) {
    let folder = root
    for (const part of file.path.split('/').slice(0, -1)) {
      const known = folder.folders.get(part)
      if (known !== undefined) {
        folder = known
        continue
      }
      const next = emptyFolder()
      folder.folders.set(part, next)
      folder = next
    }
    folder.files.push(file)
  }
  return root
}

/** A folder holding one folder and no file reads as one row, `plugins/agent-loop/src` (GitHub's file tree). */
const compacted = (name: string, folder: Folder): readonly [string, Folder] => {
  const only = folder.files.length === 0 && folder.folders.size === 1 ? [...folder.folders.entries()][0] : undefined
  return only === undefined ? [name, folder] : compacted(`${name}/${only[0]}`, only[1])
}

const byName = (folder: Folder): ReadonlyArray<readonly [string, Folder]> =>
  [...folder.folders.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([name, child]) => compacted(name, child))

const filesByName = (folder: Folder): ReadonlyArray<FileRow> => [...folder.files].sort((left, right) => left.path.localeCompare(right.path))

/** The files in the order the tree draws them: each folder's folders first, by name, then its files. */
const treeOrder = (folder: Folder): ReadonlyArray<FileRow> => [...byName(folder).flatMap(([, child]) => treeOrder(child)), ...filesByName(folder)]

const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1)
const dirOf = (path: string): string => path.slice(0, path.lastIndexOf('/') + 1)

/** A file's path as a reviewer reads it: a rename names both revisions. */
const pathText = (file: FileRow): string => (file.status === 'renamed' && file.oldPath !== null ? `${file.oldPath} → ${file.path}` : file.path)

/** The files the filter keeps, in tree order: what the tree, the list and `j`/`k` walk. */
const shownFiles = (diff: ThreadDiff, filter: string): ReadonlyArray<FileRow> => {
  const query = filter.trim().toLowerCase()
  return treeOrder(folderOf(query === '' ? diff.files : diff.files.filter(file => pathText(file).toLowerCase().includes(query))))
}

/** A file shows its lines unless it was folded by hand, or is viewed (or every file starts folded) and was not opened by hand. */
const isOpen = (model: ReviewModel, file: FileRow): boolean => model.fold[file.path] ?? (!file.viewed && !model.startCollapsed)

/** The first unviewed file after `path` in tree order, wrapping; `path` itself when every other file is viewed. */
const nextUnviewed = (files: ReadonlyArray<FileRow>, path: string): string => {
  const ordered = treeOrder(folderOf(files))
  const at = ordered.findIndex(file => file.path === path)
  const after = [...ordered.slice(at + 1), ...ordered.slice(0, Math.max(at, 0))]
  return after.find(file => !file.viewed)?.path ?? path
}

/** The change set with the marks of `paths` set to `viewed`. */
const withViewed = (diff: ThreadDiff, paths: ReadonlyArray<string>, viewed: boolean): ThreadDiff => ({
  ...diff,
  files: diff.files.map(file => (paths.includes(file.path) ? { ...file, viewed } : file)),
})

/**
 * GitHub's diffstat: five squares, green for the share added and red for the share deleted, grey when no line changed.
 * A side with any line keeps at least one square.
 */
const blocksOf = (added: number, deleted: number): ReadonlyArray<'add' | 'del' | 'none'> => {
  const total = added + deleted
  if (total === 0) return ['none', 'none', 'none', 'none', 'none']
  const green = added === 0 ? 0 : deleted === 0 ? 5 : Math.min(4, Math.max(1, Math.round((added / total) * 5)))
  return Array.from({ length: 5 }, (_, index) => (index < green ? 'add' : 'del'))
}

/** A file's base and head drawn from its hunks alone: each line at its number, the unchanged ones between blank. */
export const fromHunks = (file: FileRow) => {
  const base: Array<string> = []
  const head: Array<string> = []
  for (const hunk of file.hunks)
    for (const line of hunk.lines) {
      if (line.kind !== 'add' && line.oldLine !== null) base[line.oldLine - 1] = line.text
      if (line.kind !== 'delete' && line.newLine !== null) head[line.newLine - 1] = line.text
    }
  const join = (lines: Array<string>) => Array.from(lines, line => line ?? '').join('\n')
  return { base: file.status === 'added' ? null : join(base), head: file.status === 'deleted' ? null : join(head) }
}

/** The texts the renderer draws: the ones read for this version of the file, else the ones its hunks give. */
const textsOf = (model: ReviewModel, file: FileRow) => {
  const read = model.texts[file.path]
  return read !== undefined && read.state === 'read' && read.hunkHash === file.hunkHash ? { ...read, real: true } : { ...fromHunks(file), real: false }
}

/** The reads the open files with lines still need, each held as `reading` until it answers. */
const textReads = (model: ReviewModel, diff: ThreadDiff, pinned: Pinned | null) => {
  if (pinned === null) return { texts: model.texts, reads: [] }
  const missing = diff.files.filter(file => {
    const held = model.texts[file.path]
    return file.hunks.length > 0 && !file.binary && isOpen(model, file) && (held === undefined || held.hunkHash !== file.hunkHash)
  })
  return {
    texts: {
      ...model.texts,
      ...Object.fromEntries(missing.map(file => [file.path, { hunkHash: file.hunkHash, state: 'reading' as const, base: null, head: null }])),
    },
    reads: missing.map(file =>
      LoadTexts.make({
        root: pinned.root,
        path: file.path,
        hunkHash: file.hunkHash,
        basePath: file.status === 'added' ? null : (file.oldPath ?? file.path),
        baseRevision: file.status === 'added' ? null : (pinned.base?.commitId ?? null),
        headRevision: file.status === 'deleted' ? null : pinned.head.commitId,
      }),
    ),
  }
}

/** The file types `fs.readImage` draws, by extension. */
const imagePath = /\.(png|jpe?g|webp|gif)$/i

const imageKey = (side: Side, path: string): string => `${side}:${path}`

interface ImageSide {
  readonly side: Side
  readonly from: string
}

/**
 * The pictures a changed file is drawn with: the one before (a renamed file's under its old name), then the one after. An
 * added file has only the second and a deleted one only the first; none when the file is no image, or shows lines.
 */
const imageSides = (file: FileRow): ReadonlyArray<ImageSide> => {
  // A rename that kept every byte is no binary change, yet its picture is what there is to see.
  if (file.hunks.length > 0 || !(file.binary || file.status === 'renamed') || !imagePath.test(file.path)) return []
  const sides: ReadonlyArray<ImageSide> = [
    ...(file.status === 'added' ? [] : [{ side: 'old' as const, from: file.oldPath ?? file.path }]),
    ...(file.status === 'deleted' ? [] : [{ side: 'new' as const, from: file.path }]),
  ]
  return sides.filter(({ from }) => imagePath.test(from))
}

/** What the old side says when the change set names no base commit (a workspace of several repositories). */
const noBase = 'The version before can’t be read here: this change set names no single base commit.'

/** The images the open files still need read, each held with its version until it answers; a picture drawn stays meanwhile. */
const imageReads = (model: ReviewModel, diff: ThreadDiff, pinned: Pinned | null) => {
  const missing = diff.files
    .filter(file => isOpen(model, file))
    .flatMap(file =>
      imageSides(file).map(({ side, from }) => {
        const version = (side === 'old' ? pinned?.base : pinned?.head)?.commitId ?? ''
        // One revision's own change ends at that revision; the thread's whole change ends at the files as they are.
        return { path: file.path, side, from, version, revision: side === 'old' || diff.revision !== undefined ? version : '' }
      }),
    )
    .filter(({ path, side, version }) => model.images[imageKey(side, path)]?.version !== version)
  const held = ({ path, side, version }: (typeof missing)[number]): Image => {
    if (side === 'old' && version === '') return { version, src: '', bytes: 0, error: noBase }
    const drawn = model.images[imageKey(side, path)]
    return { version, src: drawn?.src ?? '', bytes: drawn?.bytes ?? 0, error: '' }
  }
  return {
    images: { ...model.images, ...Object.fromEntries(missing.map(each => [imageKey(each.side, each.path), held(each)])) },
    reads: missing.flatMap(({ path, side, from, revision, version }) =>
      side === 'old' && version === '' ? [] : [LoadImage.make({ threadId: diff.threadId, path, side, from, revision })],
    ),
  }
}

/** The images with one side's answer, at the version it was asked for. */
const withImage = (model: ReviewModel, side: Side, path: string, answer: Omit<Image, 'version'>): ReviewModel['images'] => {
  const key = imageKey(side, path)
  return { ...model.images, [key]: { version: model.images[key]?.version ?? '', ...answer } }
}

/** The model after a change to what is open or read: the texts and the images it now needs, and their reads. */
const withReads = (model: ReviewModel) => {
  if (model.diff === null) return { held: {}, reads: [] }
  const texts = textReads(model, model.diff, model.pinned)
  const images = imageReads(model, model.diff, model.pinned)
  return { held: { texts: texts.texts, images: images.images }, reads: [...images.reads, ...texts.reads] }
}

/**
 * Where a comment sits in its file now: re-anchored against the side's text as read (`@notrecode/annotations/anchor`).
 * Drawn from its hunks alone the file's unchanged lines are unknown, so the comment stays at its line.
 */
const placementOf = (model: ReviewModel, file: FileRow, comment: CommentRow): Placement => {
  const texts = textsOf(model, file)
  if (!texts.real) return { _tag: 'Anchored', line: comment.startLine }
  const text = comment.side === 'old' ? texts.base : texts.head
  return text === null ? { _tag: 'Outdated', line: comment.startLine } : reanchor({ line: comment.startLine, lineHash: comment.lineHash }, text)
}

const fileComments = (model: ReviewModel, file: FileRow) =>
  (model.comments ?? []).filter(comment => comment.path === file.path).map(comment => ({ comment, placement: placementOf(model, file, comment) }))

/** The words of a line, which a comment's quote carries to the agent and its anchor hashes. */
const lineTextOf = (model: ReviewModel, editing: Editor): string => {
  const file = model.diff?.files.find(candidate => candidate.path === editing.file)
  if (file === undefined) return ''
  const texts = textsOf(model, file)
  return ((editing.side === 'old' ? texts.base : texts.head) ?? '').split('\n')[editing.line - 1] ?? ''
}

/** The renderer's side for a comment's side. */
const codeSide = (side: Side) => (side === 'old' ? ('base' as const) : ('head' as const))

/** The words a comment's head says about where it is: its line, the line it moved to, or Outdated (GitHub's label). */
const placementText = (side: Side, placement: Placement) => {
  const on = side === 'old' ? 'base line' : 'line'
  return Match.valueTags(placement, {
    Anchored: ({ line }) => `Pending · ${on} ${line}`,
    Moved: ({ line, from }) => `Pending · ${on} ${line} (was ${from})`,
    Outdated: ({ line }) => `Outdated · was ${on} ${line}`,
  })
}

/** One comment under its file's code: where it sits now, and its words. */
const commentView = ReviewDef.fragment((h, comment: CommentRow, placement: Placement) =>
  h.div
    .attr('data-comment', comment.id)
    .attr('data-comment-state', placement._tag.toLowerCase())
    .attr('data-comment-line', `${comment.side}:${placement.line}`)
    .class(styles.comment)
    .children(
      h.span.class(placement._tag === 'Outdated' ? styles.outdated : styles.commentHead).children(placementText(comment.side, placement)),
      h.p.class(styles.commentBody).children(comment.comment),
    ),
)

/** The one-line input a clicked line opens: Comment (or Enter) posts it, Escape closes it without a write. */
const editorView = ReviewDef.fragment((h, model: ReviewModel, editing: Editor) =>
  h.form
    .attr('data-review-editor', `${editing.side}:${editing.line}`)
    .class(styles.editor)
    .on('submit', () => ReviewMessage.SubmittedComment())
    .on('keydown', ({ key }) => (key === 'Escape' ? ReviewMessage.ClosedEditor() : undefined), { preventDefault: true })
    .children(
      h.input
        .attr('id', 'review-line-comment')
        .attr('type', 'text')
        .attr('aria-label', `Comment on ${editing.side === 'old' ? 'base line' : 'line'} ${editing.line}`)
        .attr('autocomplete', 'off')
        .class(styles.input)
        .value(model.draft)
        .on('input', ({ value }) => ReviewMessage.DraftedComment({ body: value })),
      h.div.class(styles.editorActions).children(
        Button(h, { props: { type: 'button', disabled: model.busy || model.draft.trim() === '' }, onPress: ReviewMessage.SubmittedComment() })
          .attr('id', 'review-line-comment-add')
          .class(buttonClasses.primarySm)
          .children('Comment'),
        Button(h, { props: { type: 'button' }, onPress: ReviewMessage.ClosedEditor() })
          .attr('id', 'review-line-comment-cancel')
          .class(buttonClasses.ghostSm)
          .children('Cancel'),
      ),
    ),
)

/** One side of a changed image with its size; a failed read keeps the side's place and says why. */
const imageSideView = ReviewDef.fragment((h, model: ReviewModel, file: FileRow, side: Side) => {
  const image = model.images[imageKey(side, file.path)]
  // An added image has nothing before it, so its one picture needs no name.
  const label = file.status === 'added' ? '' : side === 'old' ? 'Before' : 'After'
  const caption = (words: string) => [label, words].filter(part => part !== '').join(' · ')
  if (image === undefined || image.src === '' || image.error !== '')
    return h.div
      .attr('data-review-image-side', side)
      .class(styles.imageFrame)
      .children(
        h.p
          .attr('data-review-image-note', side)
          .class(styles.imageNote)
          .children(caption(image === undefined || image.error === '' ? 'Reading the image…' : image.error)),
      )
  return h.figure
    .attr('data-review-image-side', side)
    .class(styles.imageFrame)
    .children(
      h.figcaption
        .attr('data-review-image-size', side)
        .class(styles.imageMeta)
        .children(caption(TextKit.bytes(image.bytes))),
      h.img
        .attr(side === 'old' ? 'data-review-image-before' : 'data-review-image', file.path)
        .attr('src', image.src)
        .attr('alt', label === '' ? file.path : `${file.path}, ${label.toLowerCase()} the change`)
        .class(styles.image),
    )
})

/** A changed image: before beside after, or the one side it has. */
const imageView = ReviewDef.fragment((h, model: ReviewModel, file: FileRow) => {
  const sides = imageSides(file)
  return h.div
    .attr('data-review-images', sides.length === 2 ? 'pair' : 'one')
    .class(styles.images)
    .children(...sides.map(({ side }) => imageSideView(h, model, file, side)))
})

/** The discussions on one file, which read under its code: a line anchor names the file as it reads now. */
const discussionsIn = (discussions: ReadonlyArray<Discussion>, file: FileRow): ReadonlyArray<Discussion> =>
  discussions.filter(entry => entry.path === file.path)

/**
 * One comment of the people's discussions (M15), drawn as the person's drafts are: its author (their picture first once
 * read, M37), the line it is on, Outdated once the line changed (GitHub), and the words. Replies sit in under their first one.
 */
const discussionView = ReviewDef.fragment((h, entry: Discussion, faces: Readonly<Record<string, string>>) =>
  h.div
    .attr('data-discussion', entry.id)
    .class(entry.reply ? `${styles.comment} ${styles.reply}` : styles.comment)
    .children(
      h.span
        .class(styles.discussionHead)
        .children(
          ProfilePictures.face(h, entry.person === undefined ? undefined : faces[ProfilePictures.keyOf(entry.person)]),
          h.span.attr('data-discussion-author', '').class(styles.author).children(entry.author),
          !entry.reply && h.span.children(`Line ${String(entry.line)}`),
          entry.outdated && !entry.reply && h.span.attr('data-discussion-outdated', '').class(styles.outdated).children('Outdated'),
        ),
      h.p.class(styles.commentBody).children(entry.text),
    ),
)

/** The renderer's events for one file: a click places `c`, its own `c` opens the input there. */
const codeMessage = (file: string, event: CodeEvent) =>
  Match.valueTags(event, {
    Placed: ({ side, line }) => ReviewMessage.Placed({ file, side: side === 'base' ? 'old' : 'new', line }),
    Comment: ({ side, line }) => ReviewMessage.OpenedEditor({ file, side: side === 'base' ? 'old' : 'new', line }),
    Narrow: () => Component.noop,
  })

/** An open file: its code (or its image, or why there is none), the comment input and its comments. */
const bodyView = ReviewDef.fragment((h, model: ReviewModel, file: FileRow) => {
  const comments = fileComments(model, file)
  const editing = model.editing !== null && model.editing.file === file.path ? model.editing : null
  const discussions = discussionsIn(model.discussions, file)
  const foot = [
    ...discussions.map(entry => discussionView(h, entry, model.faces)),
    ...(editing === null ? [] : [editorView(h, model, editing)]),
    ...comments.map(each => commentView(h, each.comment, each.placement)),
  ]
  if (file.hunks.length === 0)
    return h.div.class(styles.fileBody).children(
      imageSides(file).length > 0
        ? imageView(h, model, file)
        : h.p
            .attr('data-review-no-hunks', '')
            .class(styles.note)
            .children(file.binary ? 'Binary file: no line to comment on.' : 'No line change in this file.'),
      ...foot,
    )
  const texts = textsOf(model, file)
  return (
    h.div
      .attr('data-review-hunks', file.path)
      .attr('data-review-texts', texts.real ? 'read' : 'hunks')
      .attr('role', 'group')
      .attr('aria-label', `Changes in ${file.path}`)
      // Focusable, so the panel's keys (`n`, `p`, `c`) reach it once the hunks hold the focus, also with no pointer.
      .attr('tabindex', '0')
      .class(styles.fileBody)
      .children(
        h.div
          .key(`code:${file.path}`)
          .attr('data-review-code', file.path)
          .class(styles.code)
          .onMount(
            CodeView({
              path: file.path,
              base: texts.base,
              head: texts.head,
              layout: model.layout,
              wrap: model.wrap,
              side: 'head',
              line: 0,
              reveal: 0,
              chunk: model.chunks[file.path] ?? { count: 0, delta: 1 },
              search: 0,
              collapse: true,
              marks: [
                ...comments.filter(each => each.placement._tag !== 'Outdated').map(each => ({ side: codeSide(each.comment.side), line: each.placement.line })),
                // A discussion's line carries comments too; one written on a line since changed has no line to mark.
                ...discussions.filter(entry => !entry.reply && !entry.outdated).map(entry => ({ side: 'head' as const, line: entry.line })),
              ],
              highlightMax: model.highlightMax,
            }).pipe(Mount.map(event => codeMessage(file.path, event))),
          ),
        ...foot,
      )
  )
})

/** GitHub's five squares: how much of the file's change is added and how much deleted. */
const blocksView = (h: Html.H<typeof ReviewMessage.Type>, file: { readonly additions: number; readonly deletions: number }) =>
  h.span
    .class(styles.blocks)
    .attr('aria-hidden', 'true')
    .attr('data-blocks', '')
    .children(
      ...blocksOf(file.additions, file.deletions).map(block =>
        h.span.class(block === 'add' ? styles.blockAdd : block === 'del' ? styles.blockDel : styles.blockNone),
      ),
    )

/** A file's first change: its first added line, else where its first hunk starts. */
const firstChangeOf = (file: FileRow): number => {
  const shown = file.hunks[0]
  if (shown === undefined) return 1
  return shown.lines.find(line => line.kind === 'add')?.newLine ?? Math.max(1, shown.newStart)
}

/** The line a comment or the open button acts on: the line last clicked in the file, else its first change. */
const lineFor = (model: ReviewModel, file: FileRow): Editor =>
  model.place !== null && model.place.file === file.path ? model.place : { file: file.path, side: 'new', line: firstChangeOf(file) }

/**
 * The head's open, VS Code's Open File on a diff editor: the file as the workspace holds it, through the opener a plugin
 * declares for its path (`PathOpener`). A deleted file has nothing to open, and nothing is drawn while no plugin opens a path.
 */
const openButton = ReviewDef.fragment((h, model: ReviewModel, file: FileRow) => {
  if (file.status === 'deleted') return []
  const at = lineFor(model, file)
  const line = at.side === 'new' ? at.line : firstChangeOf(file)
  const opening = pagePathOpeners.opening({ path: file.path, line, threadId: model.threadId })
  if (opening === undefined) return []
  return [
    h.button
      .attr('type', 'button')
      .attr('data-review-open', file.path)
      .attr('data-tip', opening.title)
      .attr('aria-label', `${opening.title}: ${file.path}:${String(line)}`)
      .attr('data-head-row2', '')
      .class(styles.more)
      .on('click', () => ReviewMessage.OpenedFile({ command: opening.command.replace(/^page\./u, ''), input: opening.input }))
      .children(h.span.class(classes(styles.icon, iconMasks.file)).attr('aria-hidden', 'true')),
  ]
})

/**
 * The head's ⋯ and its menu: the entries plugins add to a file (`MenuItem` on `file`, VS Code's
 * `scm/resourceState/context`), filled with its path and the thread. Nothing is drawn while no plugin adds one.
 */
const fileMenu = ReviewDef.fragment((h, model: ReviewModel, file: FileRow) => {
  const entries = pageMenuItems.entries({ menu: 'file', facts: { path: file.path, threadId: model.threadId } })
  if (entries.length === 0) return []
  const open = model.menu === file.path
  const trigger = `review-file-menu-${file.hunkHash}`
  const button = MenuTrigger(h, {
    element: h.button
      .attr('type', 'button')
      .attr('id', trigger)
      .attr('data-head-row2', '')
      .class(styles.more)
      .attr('data-file-menu', file.path)
      .attr('aria-label', `More actions for ${file.path}`),
    props: { open, popupId: 'review-file-menu' },
    onPress: ReviewMessage.ToggledFileMenu({ path: file.path }),
  }).children(h.span.class(classes(styles.icon, iconMasks.dots)).attr('aria-hidden', 'true'))
  if (!open) return [button]
  const picked = ({ value }: { readonly value: string }) => {
    const entry = entries.find(each => each.value === value)
    return entry === undefined ? undefined : ReviewMessage.PickedFileEntry(pageMenuItems.runArgs(entry))
  }
  return [
    button,
    Menu(h, {
      key: 'file-menu',
      props: {
        open: true,
        id: 'review-file-menu',
        triggerId: trigger,
        items: entries.map(entry => ({ value: entry.value, label: entry.label })),
        side: 'bottom',
        align: 'end',
      },
      onEmit: {
        Picked: picked,
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
        RequestedOpen: () => undefined,
        RequestedClose: () => ReviewMessage.ClosedFileMenu(),
      },
      view: menu =>
        menu.positioner(h.div.class(styles.menuPositioner)).children(
          menu
            .popup(h.div.class(styles.menuPopup))
            .attr('aria-label', `Actions for ${file.path}`)
            .children(
              ...entries.map(entry =>
                menu
                  .item({ element: h.div, value: entry.value })
                  .class(styles.menuEntry)
                  .attr('data-file-menu-item', entry.value)
                  .children(
                    h.span.class(iconMasks[entry.icon !== undefined && isMask(entry.icon) ? entry.icon : 'command']).attr('aria-hidden', 'true'),
                    h.span.class(classes(styles.menuLabel, truncate)).children(entry.label),
                  ),
              ),
            ),
        ),
    }),
  ]
})

/** One file of the list: its sticky head (fold, status, path, counts, open, menu, Viewed) over its lines while it is open. */
const fileView = ReviewDef.fragment((h, model: ReviewModel, diff: ThreadDiff, file: FileRow) => {
  const open = isOpen(model, file)
  if (model.toolbar === 'source') return compactFileView(h, model, file, open)
  return h.section
    .key(file.path)
    .attr('data-review-file', file.path)
    .attr('data-current', String(model.file === file.path))
    .attr('data-viewed', String(file.viewed))
    .attr('data-open', String(open))
    .attr('aria-label', file.path)
    .class(styles.fileBox)
    .children(
      h.div
        .attr('data-review-file-head', file.path)
        .class(open ? styles.fileHead : styles.fileHeadFolded)
        .children(
          h.button
            .attr('type', 'button')
            .attr('data-review-fold', file.path)
            .attr('aria-expanded', String(open))
            .attr('aria-label', `${open ? 'Fold' : 'Open'} ${file.path}`)
            .class(styles.fold)
            .on('click', () => ReviewMessage.ToggledFold({ path: file.path }))
            .children(h.span.class(classes(styles.foldIcon, iconMasks.chevronDown)).attr('aria-hidden', 'true')),
          h.span
            .attr('data-file-status', letter[file.status])
            .attr('aria-label', file.status)
            .class(classes(styles.status, statusStyle[file.status]))
            .children(letter[file.status]),
          // GitHub's order: the change's size beside the fold, then the path it is about.
          h.span
            .attr('data-head-counts', '')
            .class(styles.headCounts)
            .children(
              ...(file.additions + file.deletions === 0
                ? []
                : [
                    h.span.class(classes(diffColors.added, styles.added)).children(`+${file.additions}`),
                    h.span.class(classes(diffColors.removed, styles.removed)).children(`−${file.deletions}`),
                    blocksView(h, file),
                  ]),
            ),
          h.span
            .attr('data-head-path', '')
            .attr('data-tip', pathText(file))
            .attr('data-tip-when', 'cut')
            .class(styles.headPath)
            .children(
              ...(file.status === 'renamed' && file.oldPath !== null
                ? [h.span.attr('data-file-old', '').class(styles.headDir).children(`${file.oldPath}\u00a0→\u00a0`)]
                : []),
              h.span.class(styles.headDir).children(dirOf(file.path)),
              h.span.class(styles.headName).children(nameOf(file.path)),
            ),
          ...openButton(h, model, file),
          ...fileMenu(h, model, file),
          ...(model.comments === null || file.hunks.length === 0 || !open
            ? []
            : [
                h.button
                  .attr('type', 'button')
                  .attr('data-review-comment', file.path)
                  .attr('aria-label', `Comment on a line of ${file.path}`)
                  .attr('aria-keyshortcuts', 'c')
                  .attr('data-tip', 'Comment on the line last clicked (c)')
                  .attr('data-head-row2', '')
                  .class(styles.more)
                  .on('click', () => ReviewMessage.AskedComment({ file: file.path }))
                  .children(h.span.class(classes(styles.icon, iconMasks.chat)).attr('aria-hidden', 'true')),
              ]),
          h.label
            .attr('data-head-row2', '')
            .class(file.viewed ? styles.viewedOn : styles.viewed)
            .children(
              h.input
                .attr('type', 'checkbox')
                .attr('data-review-viewed', file.path)
                .attr('aria-keyshortcuts', 'v')
                .checked(file.viewed)
                .on('click', () => ReviewMessage.ToggledViewed({ path: file.path })),
              h.span.attr('data-viewed-word', '').children('Viewed'),
            ),
        ),
      open && bodyView(h, model, file),
    )
})

/**
 * One file under the source toolbar (VS Code's Changes view, the mirrored app's diff list): a single row of fold, status,
 * path and counts over its lines while open. Viewed stays on its key (`v`); the full head keeps Open and the file menu.
 */
const compactFileView = ReviewDef.fragment((h, model: ReviewModel, file: FileRow, open: boolean) =>
  h.section
    .key(file.path)
    .attr('data-review-file', file.path)
    .attr('data-current', String(model.file === file.path))
    .attr('data-viewed', String(file.viewed))
    .attr('data-open', String(open))
    .attr('aria-label', file.path)
    .class(styles.fileBox)
    .children(
      h.div
        .attr('data-review-file-head', file.path)
        .class(styles.headCompact)
        .children(
          h.button
            .attr('type', 'button')
            .attr('data-review-fold', file.path)
            .attr('aria-expanded', String(open))
            .attr('aria-label', `${open ? 'Fold' : 'Open'} ${file.path}`)
            .class(styles.fold)
            .on('click', () => ReviewMessage.ToggledFold({ path: file.path }))
            .children(h.span.class(classes(styles.foldIcon, iconMasks.chevronDown)).attr('aria-hidden', 'true')),
          h.span
            .attr('data-file-status', letter[file.status])
            .attr('aria-label', file.status)
            .class(classes(styles.statusIcon, statusStyle[file.status], statusIconMasks[file.status]))
            .attr('aria-hidden', 'true'),
          h.span
            .attr('data-head-path', '')
            .attr('data-tip', pathText(file))
            .attr('data-tip-when', 'cut')
            .class(classes(styles.headPath, styles.headPathSans))
            .children(
              h.span.class(classes(styles.headDir, styles.headDirSource)).children(dirOf(file.path)),
              h.span.class(classes(styles.headName, styles.headNameSource)).children(nameOf(file.path)),
            ),
          h.span
            .attr('data-head-counts', '')
            .class(styles.headCounts)
            .children(
              h.span.class(classes(diffColors.added, styles.added)).children(`+${file.additions}`),
              h.span.class(classes(diffColors.removed, styles.removed)).children(`−${file.deletions}`),
            ),
        ),
      open && bodyView(h, model, file),
    ),
)

/** One file in the tree: its name, its five squares and its status letter (a check once viewed); right-click opens its menu. */
const treeRow = ReviewDef.fragment((h, model: ReviewModel, file: FileRow) =>
  h.li
    .key(file.path)
    .class(styles.treeItem)
    .children(
      h.button
        .attr('type', 'button')
        .attr('data-file', file.path)
        .attr('data-selected', String(model.file === file.path))
        .attr('data-binary', String(file.binary))
        .attr('data-viewed', String(file.viewed))
        .attr('data-tip', pathText(file))
        .attr('data-tip-when', 'cut')
        .attr('aria-current', model.file === file.path ? 'true' : 'false')
        .class(model.file === file.path ? styles.treeRowOn : styles.treeRow)
        .on('click', () => ReviewMessage.SelectedFile({ path: file.path }))
        .on(
          'contextmenu',
          () =>
            pageMenuItems.entries({ menu: 'file', facts: { path: file.path, threadId: model.threadId } }).length === 0
              ? undefined
              : ReviewMessage.ToggledFileMenu({ path: file.path }),
          { preventDefault: true },
        )
        .children(
          h.span.class(classes(styles.icon, iconMasks.file)).attr('aria-hidden', 'true'),
          h.span.class(file.viewed ? styles.nameViewed : styles.name).children(nameOf(file.path)),
          file.viewed
            ? h.span.attr('aria-label', 'viewed').class(classes(styles.check, iconMasks.check)).attr('data-file-status', 'viewed')
            : model.toolbar === 'source'
              ? h.span
                  .attr('data-file-status', letter[file.status])
                  .attr('aria-label', file.status)
                  .attr('aria-hidden', 'true')
                  .class(classes(styles.statusIcon, statusStyle[file.status], statusIconMasks[file.status]))
              : h.span
                  .attr('data-file-status', letter[file.status])
                  .attr('aria-label', file.status)
                  .class(classes(styles.status, statusStyle[file.status]))
                  .children(letter[file.status]),
        ),
    ),
)

/** A folder's list holds the lists of its folders, so its own type is named here: an inferred one would be circular. */
type FolderList = Html.Element<typeof ReviewMessage.Type, never, Html.EventsOf<'ul'>, HTMLUListElement, 'ul'>

/** One level of the tree: its folders (one-child chains read as one row) first, then the files that sit in it. */
const folderView = ReviewDef.fragment((h, model: ReviewModel, folder: Folder, prefix: string): FolderList =>
  h.ul.class(prefix === '' ? styles.tree : styles.treeIn).children(
    ...byName(folder).map(([name, child]) => {
      const path = prefix === '' ? name : `${prefix}/${name}`
      const open = !model.dirs.includes(path)
      return h.li
        .key(path)
        .attr('data-dir', path)
        .class(styles.folder)
        .children(
          h.button
            .attr('type', 'button')
            .attr('data-dir-toggle', path)
            .attr('aria-expanded', String(open))
            .class(styles.folderRow)
            .on('click', () => ReviewMessage.ToggledDir({ path }))
            .children(
              h.span.class(classes(styles.foldIcon, iconMasks.chevronDown)).attr('aria-hidden', 'true'),
              h.span.class(classes(styles.icon, iconMasks.folder)).attr('aria-hidden', 'true'),
              h.span.class(styles.name).children(name),
            ),
          open && folderView(h, model, child, path),
        )
    }),
    ...filesByName(folder).map(file => treeRow(h, model, file)),
  ),
)

/** GitHub's toolbar: the file count, the review's progress, the totals, then Unified and Split. */
const summaryView = ReviewDef.fragment((h, model: ReviewModel, diff: ThreadDiff) => {
  const viewed = diff.files.filter(file => file.viewed).length
  const files = TextKit.plural({ count: diff.stats.files, one: 'file' })
  if (model.toolbar === 'source') return sourceSummaryView(h, model, diff)
  return h.div
    .attr('id', 'review-header')
    .attr('data-review-stats', '')
    .class(styles.summary)
    .children(
      h.button
        .attr('type', 'button')
        .attr('data-review-tree-toggle', '')
        .attr('aria-expanded', String(model.treeOpen))
        .class(styles.treeToggle)
        .on('click', () => ReviewMessage.ToggledTree())
        .children(h.span.class(classes(styles.icon, iconMasks.folder)).attr('aria-hidden', 'true'), files),
      h.span.class(styles.count).children(files),
      ...(diff.files.length === 0
        ? []
        : [
            h.span.class(styles.progress).children(
              h.span.attr('data-review-progress', '').children(`${viewed} of ${diff.files.length} viewed`),
              h.span
                .class(styles.track)
                .attr('aria-hidden', 'true')
                .children(h.span.class(styles.trackFill).style({ width: `${Math.round((viewed / diff.files.length) * 100)}%` })),
            ),
          ]),
      h.span
        .class(styles.progress)
        .attr(
          'data-tip',
          diff.revision !== undefined
            ? `Revision ${diff.revision.slice(0, 12)} against its parent`
            : diff.base === ''
              ? 'No base revision'
              : `Against ${diff.base.slice(0, 12)}`,
        )
        .children(
          h.span.class(classes(diffColors.added, styles.added)).children(`+${diff.stats.additions}`),
          h.span.class(classes(diffColors.removed, styles.removed)).children(`−${diff.stats.deletions}`),
          blocksView(h, { additions: diff.stats.additions, deletions: diff.stats.deletions }),
        ),
      ...(diff.stats.binary === 0 ? [] : [h.span.class(styles.aside).children(`${diff.stats.binary} binary`)]),
      h.span
        .class(styles.aside)
        .children(diff.revision !== undefined ? `revision ${diff.revision.slice(0, 12)}` : diff.base === '' ? 'no base' : `base ${diff.base.slice(0, 12)}`),
      ...(diff.repos.length === 0
        ? []
        : [h.span.class(styles.aside).children(TextKit.plural({ count: diff.repos.length, one: 'repository', many: 'repositories' }))]),
      h.div.class(styles.summaryEnd).children(
        Button(h, { props: { type: 'button' }, onPress: ReviewMessage.ToggledWrap() })
          .attr('data-review-wrap', model.wrap ? 'true' : 'false')
          .attr('aria-pressed', String(model.wrap))
          .class(classes(model.wrap ? buttonClasses.secondarySm : buttonClasses.ghostSm, styles.wrap))
          .children('Wrap'),
        h.div
          .attr('data-review-layout-toggle', '')
          .class(styles.layouts)
          .children(
            Button(h, { props: { type: 'button' }, onPress: ReviewMessage.ToggledLayout({ layout: 'unified' }) })
              .attr('data-review-layout', 'unified')
              .attr('aria-pressed', String(model.layout === 'unified'))
              .class(model.layout === 'unified' ? buttonClasses.secondarySm : buttonClasses.ghostSm)
              .children('Unified'),
            Button(h, { props: { type: 'button' }, onPress: ReviewMessage.ToggledLayout({ layout: 'split' }) })
              .attr('data-review-layout', 'split')
              .attr('aria-pressed', String(model.layout === 'split'))
              .class(model.layout === 'split' ? buttonClasses.secondarySm : buttonClasses.ghostSm)
              .children('Split'),
          ),
      ),
    )
})

/** What the change set is compared against, as a person names it: `main`, a short revision, or nothing. */
const baseName = (model: ReviewModel, diff: ThreadDiff): string =>
  diff.revision !== undefined ? `${diff.revision.slice(0, 12)}^` : (model.pinned?.base?.label ?? (diff.base === '' ? '' : diff.base.slice(0, 12)))

/** t3code's diff row (`reviews.toolbar: source`): `Changes ▾` opens the file list, `vs main`, the totals, then one compact icon toolbar. */
const sourceSummaryView = ReviewDef.fragment((h, model: ReviewModel, diff: ThreadDiff) => {
  const base = baseName(model, diff)
  const allOpen = diff.files.length > 0 && diff.files.every(file => isOpen(model, file))
  const tool = (
    icon: keyof typeof iconMasks,
    label: string,
    onPress: typeof ReviewMessage.Type,
    options: { readonly pressed?: boolean; readonly marker?: string; readonly value?: string } = {},
  ) => {
    const button = h.button
      .attr('type', 'button')
      .attr('aria-label', label)
      .attr('data-tip', label)
      .class(styles.toolButton)
      .on('click', () => onPress)
      .children(h.span.class(classes(styles.toolIcon, iconMasks[icon])).attr('aria-hidden', 'true'))
    if (options.marker === undefined) return button
    const marked = button.attr(options.marker, options.value ?? (options.pressed === undefined ? '' : String(options.pressed)))
    return options.pressed === undefined ? marked : marked.attr('aria-pressed', String(options.pressed))
  }
  return h.div
    .attr('id', 'review-header')
    .attr('data-review-stats', '')
    .attr('data-review-toolbar', 'source')
    .class(styles.summary)
    .children(
      h.button
        .attr('type', 'button')
        .attr('data-review-source-toggle', '')
        .attr('aria-expanded', String(model.treeOpen))
        .attr('aria-label', model.treeOpen ? 'Hide the changed files' : 'Show the changed files')
        .class(styles.sourceToggle)
        .on('click', () => ReviewMessage.ToggledTree())
        .children(h.span.children('Changes'), h.span.class(classes(styles.foldIcon, iconMasks.chevronDown)).attr('aria-hidden', 'true')),
      ...(base === '' ? [] : [h.span.attr('data-review-base', '').class(styles.aside).children(`vs ${base}`)]),
      h.span
        .class(styles.progress)
        .children(
          h.span.class(classes(diffColors.added, styles.added)).children(`+${diff.stats.additions}`),
          h.span.class(classes(diffColors.removed, styles.removed)).children(`−${diff.stats.deletions}`),
        ),
      h.div.class(styles.summaryEnd).children(
        h.div.class(styles.toolbar).attr('role', 'toolbar').attr('aria-label', 'Diff tools').children(
          tool('refresh', 'Refresh diff', ReviewMessage.Retried(), { marker: 'data-review-refresh' }),
          tool(allOpen ? 'collapse' : 'expand', allOpen ? 'Collapse all files' : 'Expand all files', ReviewMessage.FoldedAll({ open: !allOpen }), {
            marker: 'data-review-collapse-all',
          }),
          tool('rows', 'Unified diff view', ReviewMessage.ToggledLayout({ layout: 'unified' }), {
            pressed: model.layout === 'unified',
            marker: 'data-review-layout',
            value: 'unified',
          }),
          tool('columns', 'Split diff view', ReviewMessage.ToggledLayout({ layout: 'split' }), {
            pressed: model.layout === 'split',
            marker: 'data-review-layout',
            value: 'split',
          }),
          tool('textWrap', model.wrap ? 'Disable line wrapping' : 'Enable line wrapping', ReviewMessage.ToggledWrap(), {
            pressed: model.wrap,
            marker: 'data-review-wrap',
            value: String(model.wrap),
          }),
          tool('whitespace', model.whitespace ? 'Show whitespace changes' : 'Hide whitespace changes', ReviewMessage.ToggledWhitespace(), {
            pressed: model.whitespace,
            marker: 'data-review-whitespace',
          }),
          tool('tree', model.treeOpen ? 'Hide the changed files tree' : 'Show the changed files tree', ReviewMessage.ToggledTree(), {
            pressed: model.treeOpen,
            marker: 'data-review-tree-toggle',
          }),
        ),
      ),
    )
})

/**
 * The lane a pane scrolls in: the nearest ancestor that scrolls vertically. A reveal moves that one element's
 * `scrollTop`, so a key in a docked pane never scrolls the window and the Review pane beside it keeps its place.
 */
const laneOf = (from: Element): HTMLElement | null => {
  for (let node = from.parentElement; node !== null; node = node.parentElement) {
    if (!(node instanceof HTMLElement)) continue
    const overflowY = getComputedStyle(node).overflowY
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 1) return node
  }
  return null
}

/** A revealed head stands this far from the lane's top: under the summary bar that sticks there, with a little room. */
const revealMargin = Number.parseInt(summaryHeight, 10) + 8

/** Brings a file's head to the top of the lane (GitHub's jump to a file). No motion, no focus move. */
const reveal = (element: Element, file: string): void => {
  const box = [...element.querySelectorAll('[data-review-file]')].find(node => node.getAttribute('data-review-file') === file)
  if (box === undefined) return
  const lane = laneOf(element)
  if (lane === null) return
  lane.scrollTop += box.getBoundingClientRect().top - lane.getBoundingClientRect().top - revealMargin
}

/**
 * Reveals the file once a key or a tree row moved to it: the panel's `reveal` counter grows only then, so loading the
 * change set or a comment that reloads it never jumps the reviewer's place. It reads the layout and never focuses anything.
 */
export const RevealFile = Mount.make('ReviewRevealFile', { args: { file: Schema.String, reveal: Schema.Int } }, (element: Element, args, changes) =>
  Effect.gen(function* () {
    let moved = args.reveal
    yield* Stream.runForEach(changes, next =>
      Effect.sync(() => {
        if (next.reveal <= moved) return
        moved = next.reveal
        reveal(element, next.file)
      }),
    )
  }).pipe(Effect.as(Component.noop)),
)

/** The panel's own keys: `j`/`k` files, `n`/`p` (and `N`) changes, `c` a comment, `v` Viewed, `/` the filter. */
const panelKey = (input: { readonly key: string; readonly shift: boolean; readonly current: string }) => {
  if (input.key === 'v' && input.current !== '') return ReviewMessage.ToggledViewed({ path: input.current })
  if (input.key === 'j' || input.key === 'k') return ReviewMessage.MovedFile({ delta: input.key === 'j' ? 1 : -1 })
  if (input.key === 'n') return ReviewMessage.MovedHunk({ delta: input.shift ? -1 : 1 })
  if (input.key === 'N' || input.key === 'p') return ReviewMessage.MovedHunk({ delta: -1 })
  if (input.key === 'c' && input.current !== '') return ReviewMessage.AskedComment({ file: input.current })
  if (input.key === '/') return ReviewMessage.FocusedFilter()
  return undefined
}

/** The panel's one line for a state without a diff: no thread, or a workspace the change set cannot be read from. */
const noteView = ReviewDef.fragment((h, id: string, text: string) => h.p.attr('data-review-note', id).class(settingsNote).children(text))

/** The model moved to one file's head: the keys act on it and the lane scrolls to it. */
const atFile = (model: ReviewModel, path: string) => ({ file: path, reveal: model.reveal + 1 })

const focusFilter = HtmlCommand.focus(FilterField, () => ReviewMessage.Focused())

/**
 * Files whose end left through the top of their lane, as the reader scrolls down past them. A file leaving through the
 * bottom (scrolling back up) is not read through. Without an observer (a test's DOM) nothing is reported.
 */
const scrolledPast = Stream.callback<string>(queue =>
  Effect.gen(function* () {
    if (!('IntersectionObserver' in globalThis && 'MutationObserver' in globalThis && 'document' in globalThis)) return
    const observer = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new IntersectionObserver(entries => {
            for (const entry of entries) {
              const path = entry.target.getAttribute('data-review-file')
              if (entry.isIntersecting || path === null) continue
              const lane = laneOf(entry.target)
              const top = lane === null ? 0 : lane.getBoundingClientRect().top
              if (entry.boundingClientRect.bottom <= top + 1) Queue.offerUnsafe(queue, path)
            }
          }),
      ),
      each => Effect.sync(() => each.disconnect()),
    )
    const watched = new Set<Element>()
    const scan = () => {
      for (const node of document.querySelectorAll('[data-review-file]')) {
        if (watched.has(node)) continue
        watched.add(node)
        observer.observe(node)
      }
    }
    scan()
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const mutations = new MutationObserver(scan)
        mutations.observe(document.body, { childList: true, subtree: true })
        return mutations
      }),
      mutations => Effect.sync(() => mutations.disconnect()),
    )
  }).pipe(Effect.andThen(Effect.never)),
).pipe(Stream.map(path => ReviewMessage.ScrolledPast({ path })))

export const ReviewNoDeps = ReviewDef.make({
  init: $ =>
    $.set({
      threadId: '',
      diff: null,
      file: '',
      layout: 'unified',
      wrap: false,
      reveal: 0,
      chunks: {},
      place: null,
      editing: null,
      draft: '',
      note: '',
      error: '',
      busy: false,
      images: {},
      menu: '',
      filter: '',
      fold: {},
      treeOpen: false,
      dirs: [],
      comments: null,
      discussions: [],
      faces: {},
      pinned: null,
      texts: {},
      highlightMax: defaultHighlightMax,
      markViewedOnScroll: false,
      startCollapsed: false,
      toolbar: 'progress',
      whitespace: false,
    }).run(
      reviewUrl.load(values => ReviewMessage.ReadUrl(values)),
      LoadThreadDiff.make(),
    ),
  update: {
    Loaded: ($, { diff, comments, rights, markViewedOnScroll, startCollapsed, toolbar, pinned, highlightMax, discussions }) => {
      const file = diff.files.some(known => known.path === $.model.file)
        ? $.model.file
        : ((shownFiles(diff, '').find(known => !known.viewed) ?? shownFiles(diff, '')[0])?.path ?? '')
      const loaded = $.evolve({
        threadId: diff.threadId,
        diff,
        comments: comments === null || !mayComment(rights ?? null) ? null : [...comments],
        discussions: [...(discussions ?? [])],
        file,
        editing: null,
        draft: '',
        note: '',
        error: '',
        busy: false,
        markViewedOnScroll: markViewedOnScroll ?? $.model.markViewedOnScroll,
        startCollapsed: startCollapsed ?? $.model.startCollapsed,
        toolbar: toolbar ?? $.model.toolbar,
        highlightMax: highlightMax ?? $.model.highlightMax,
        pinned: pinned === undefined ? $.model.pinned : pinned,
      })
      const { held, reads } = withReads(loaded.model)
      return loaded.evolve(held).run(...reads)
    },
    Refused: ($, { hint }) => $.evolve({ diff: null, note: hint, error: '', busy: false }),
    SelectedFile: ($, { path }) => {
      const next = $.evolve({ ...atFile($.model, path), fold: { ...$.model.fold, [path]: true }, treeOpen: false })
      const { held, reads } = withReads(next.model)
      return next.evolve(held).run(...reads)
    },
    MovedFile: ($, { delta }) => {
      const files = $.model.diff === null ? [] : shownFiles($.model.diff, $.model.filter)
      if (files.length === 0) return $
      const at = files.findIndex(file => file.path === $.model.file)
      const next = files[at === -1 ? (delta > 0 ? 0 : files.length - 1) : (((at + delta) % files.length) + files.length) % files.length]
      return next === undefined ? $ : $.evolve(atFile($.model, next.path))
    },
    MovedHunk: ($, { delta }) => {
      const file = $.model.diff?.files.find(known => known.path === $.model.file)
      if (file === undefined || file.hunks.length === 0 || !isOpen($.model, file)) return $
      const count = ($.model.chunks[file.path]?.count ?? 0) + 1
      return $.evolve({ chunks: { ...$.model.chunks, [file.path]: { count, delta } } })
    },
    ToggledFold: ($, { path }) => {
      const file = $.model.diff?.files.find(known => known.path === path)
      if (file === undefined) return $
      const next = $.evolve({ fold: { ...$.model.fold, [path]: !isOpen($.model, file) } })
      const { held, reads } = withReads(next.model)
      return next.evolve(held).run(...reads)
    },
    FilteredFiles: ($, { query }) => $.evolve({ filter: query }).run(reviewUrl.save({ q: query })),
    ReadUrl: ($, { q }) => $.evolve({ filter: q }),
    FocusedFilter: $ => $.evolve({ treeOpen: true }).run(focusFilter),
    Focused: $ => $,
    ToggledTree: $ => $.evolve({ treeOpen: !$.model.treeOpen }),
    ToggledDir: ($, { path }) => $.evolve({ dirs: $.model.dirs.includes(path) ? $.model.dirs.filter(dir => dir !== path) : [...$.model.dirs, path] }),
    TextsLoaded: ($, { path, hunkHash, base, head }) =>
      $.model.texts[path]?.hunkHash === hunkHash ? $.evolve({ texts: { ...$.model.texts, [path]: { hunkHash, state: 'read', base, head } } }) : $,
    TextsFailed: ($, { path, hunkHash }) =>
      $.model.texts[path]?.hunkHash === hunkHash ? $.evolve({ texts: { ...$.model.texts, [path]: { hunkHash, state: 'failed', base: null, head: null } } }) : $,
    Placed: ($, { file, side, line }) => $.evolve({ place: { file, side, line }, file }),
    AskedComment: ($, { file }) => {
      const known = $.model.diff?.files.find(each => each.path === file)
      if (known === undefined || $.model.comments === null) return $
      return $.evolve({ editing: lineFor($.model, known), draft: '', error: '' })
    },
    ToggledLayout: ($, { layout }) => $.evolve({ layout }),
    ToggledWrap: $ => $.evolve({ wrap: !$.model.wrap }),
    FoldedAll: ($, { open }) => {
      const diff = $.model.diff
      if (diff === null) return $.evolve({})
      const fold = Object.fromEntries(diff.files.map(file => [file.path, open]))
      const next = $.evolve({ fold })
      const { held, reads } = withReads(next.model)
      return next.evolve(held).run(...reads)
    },
    ToggledWhitespace: $ => $.evolve({ whitespace: !$.model.whitespace }),
    RanCommand: ($, { command, input }) => $.emit(IslandEvents.RunCommand({ command, input })),
    // Without the annotations plugin a line has nowhere to keep a comment: no input opens.
    OpenedEditor: ($, { file, line, side }) => ($.model.comments === null ? $.evolve({}) : $.evolve({ editing: { file, line, side }, draft: '', error: '' })),
    ClosedEditor: $ => $.evolve({ editing: null, draft: '' }),
    ToggledFileMenu: ($, { path }) => $.evolve({ menu: $.model.menu === path ? '' : path }),
    ClosedFileMenu: $ => $.evolve({ menu: '' }),
    PickedFileEntry: ($, { command, input }) => $.evolve({ menu: '' }).emit(IslandEvents.RunCommand({ command, input })),
    OpenedFile: ($, { command, input }) => $.evolve({}).emit(IslandEvents.RunCommand({ command, input })),
    DraftedComment: ($, { body }) => $.evolve({ draft: body }),
    SubmittedComment: $ => {
      const editing = $.model.editing
      const body = $.model.draft.trim()
      // Enter and the button both reach this message, and a write already in flight owns the line until it answers.
      if (editing === null || body === '' || $.model.busy) return $.evolve({})
      const text = lineTextOf($.model, editing)
      const pinned = $.model.pinned
      const revision = pinned === null ? '' : editing.side === 'old' ? (pinned.base?.changeId ?? '') : pinned.head.changeId
      const comment = Comment.make({
        threadId: $.model.threadId,
        file: editing.file,
        line: editing.line,
        side: editing.side,
        // An empty line still quotes something; its anchor hash is the empty line's.
        text: text.trim() === '' ? ' ' : text,
        body,
        revision,
      })
      return $.evolve({ busy: true, error: '' }).run(comment)
    },
    Commented: $ => $.evolve({ busy: false, editing: null, draft: '' }).run(LoadThreadDiff.make()),
    // Each read is the whole answer for the people shown: a picture removed since the last one goes.
    Faces: ($, { pictures }) => $.evolve({ faces: pictures }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
    Retried: $ => $.evolve({ error: '' }).run(LoadThreadDiff.make()),
    ToggledViewed: ($, { path }) => {
      const diff = $.model.diff
      const file = diff?.files.find(known => known.path === path)
      if (diff === null || file === undefined) return $.evolve({})
      const viewed = !file.viewed
      const next = withViewed(diff, [path], viewed)
      // A hand fold gives way to the mark: viewed folds the file, unviewed opens it (GitHub).
      const fold = Record.remove($.model.fold, path)
      const mark = MarkViewed.make({ threadId: $.model.threadId, files: [{ path, hunkHash: file.hunkHash }], viewed })
      if (!viewed) {
        const opened = $.evolve({ diff: next, fold, error: '' })
        const { held, reads } = withReads(opened.model)
        return opened.evolve(held).run(mark, ...reads)
      }
      if (path !== $.model.file) return $.evolve({ diff: next, fold, error: '' }).run(mark)
      // Marking the current file viewed moves on to the next one left to read, as GitHub collapses it and scrolls on.
      const shown = nextUnviewed(next.files, path)
      if (shown === path) return $.evolve({ diff: next, fold, error: '' }).run(mark)
      return $.evolve({ diff: next, fold, error: '', ...atFile($.model, shown), editing: null, draft: '' }).run(mark)
    },
    MarkedViewed: $ => $.evolve({}),
    // Read through, so viewed; it stays open where it is, so folding it never pulls the lines being read upward.
    ScrolledPast: ($, { path }) => {
      const diff = $.model.diff
      const file = diff?.files.find(known => known.path === path)
      if (!$.model.markViewedOnScroll || diff === null || file === undefined || file.viewed) return $.evolve({})
      const mark = MarkViewed.make({ threadId: $.model.threadId, files: [{ path, hunkHash: file.hunkHash }], viewed: true })
      return $.evolve({ diff: withViewed(diff, [path], true), fold: { ...$.model.fold, [path]: true } }).run(mark)
    },
    ImageLoaded: ($, { path, side, src, bytes }) => $.evolve({ images: withImage($.model, side, path, { src, bytes, error: '' }) }),
    ImageFailed: ($, { path, side, message }) => $.evolve({ images: withImage($.model, side, path, { src: '', bytes: 0, error: message }) }),
    ViewedFailed: ($, { message, paths, viewed }) => {
      const diff = $.model.diff
      if (diff === null) return $.evolve({ error: message })
      return $.evolve({ error: message, diff: withViewed(diff, paths, viewed) })
    },
  },
  subscriptions: ({ model }) => [
    Subscription.make('reviewUrl', reviewUrl.changes.pipe(Stream.map(values => ReviewMessage.ReadUrl(values)))),
    model.markViewedOnScroll ? Subscription.make('scrolledPast', model.threadId, () => scrolledPast) : false,
    // The discussions' authors' faces, read again when the people change or a picture may have (M37).
    facePeopleOf(model.discussions).length !== 0 && ProfilePictures.watch(facePeopleOf(model.discussions), pictures => ReviewMessage.Faces({ pictures })),
  ],
  view: (h, model) => {
    const key = { 'data-review-panel': '' }
    const diff = model.diff
    if (diff === null)
      return h.section
        .attrs(key)
        .class(panelClasses.page)
        .children(
          model.error !== ''
            ? PanelParts.failedRead(h, {
                title: 'Couldn’t read the changes. The thread’s files are untouched.',
                reason: model.error,
                retry: ReviewMessage.Retried(),
              })
            : model.note !== ''
              ? noteView(h, 'no-thread', model.note)
              : PanelParts.loading(h, { label: 'Reading the changes' }),
        )
    // A thread without a workspace has no change set at all: the panel's empty state, its note in plain words.
    if (diff.source === 'none')
      return h.section
        .attrs(key)
        .class(panelClasses.page)
        .children(
          PanelParts.empty(h, {
            icon: iconMasks.diff,
            title: 'No workspace yet',
            text: (diff.note ?? 'This thread has no change set yet.').replaceAll('`', ''),
            marker: 'data-review-empty',
          }),
        )
    const files = shownFiles(diff, model.filter)
    const shownSet = new Set(files.map(file => file.path))
    return (
      h.section
        .attrs(key)
        .attr('aria-busy', String(model.busy))
        .attr('data-review-current', model.file)
        .attr('data-review-toolbar', model.toolbar)
        // The keys are the panel's, never the page's: the section takes the keydown of anything focused inside it.
        .on('keydown', ({ key, shift, editable }) => (editable ? undefined : panelKey({ key, shift, current: model.file })), { preventDefault: true })
        .class(classes(settingsPanel, styles.panel))
        .children(
          model.error === ''
            ? h.p.attr('data-review-error', '')
            : h.p.attr('data-review-error', '').attr('role', 'alert').class(inlineError).children(model.error),
          ...(model.toolbar === 'source'
            ? [
                h.div
                  .attr('role', 'tablist')
                  .attr('aria-label', 'Diff')
                  .attr('data-review-tabs', '')
                  .class(styles.sourceTabs)
                  .children(
                    h.span
                      .attr('role', 'tab')
                      .attr('aria-selected', 'true')
                      .class(styles.sourceTab)
                      .children(h.span.class(classes(styles.icon, iconMasks.diff)).attr('aria-hidden', 'true'), h.span.children('Diff')),
                    h.div.class(styles.sourceTabsEnd).children(
                      h.button
                        .attr('type', 'button')
                        .attr('data-review-tab-add', '')
                        .attr('aria-label', 'Add panel')
                        .attr('data-tip', 'Add panel')
                        .class(styles.toolButton)
                        .on('click', () => ReviewMessage.RanCommand({ command: 'panel.open', input: { kind: 'files' } }))
                        .children(h.span.class(classes(styles.toolIcon, iconMasks.plus)).attr('aria-hidden', 'true')),
                      h.button
                        .attr('type', 'button')
                        .attr('data-review-expand', '')
                        .attr('aria-label', 'Maximize panel')
                        .attr('data-tip', 'Maximize panel')
                        .class(styles.toolButton)
                        .on('click', () => ReviewMessage.RanCommand({ command: 'layout.command', input: { command: 'maximize' } }))
                        .children(h.span.class(classes(styles.toolIcon, iconMasks.expand)).attr('aria-hidden', 'true')),
                      h.button
                        .attr('type', 'button')
                        .attr('data-review-panel-toggle', 'details')
                        .attr('aria-label', 'Toggle thread details panel')
                        .attr('data-tip', 'Toggle thread details panel')
                        .class(styles.toolButton)
                        .on('click', () => ReviewMessage.RanCommand({ command: 'context.toggle', input: {} }))
                        .children(h.span.class(classes(styles.toolIcon, iconMasks.squareMenu)).attr('aria-hidden', 'true')),
                      h.button
                        .attr('type', 'button')
                        .attr('data-review-panel-toggle', 'terminal')
                        .attr('aria-label', 'Toggle terminal drawer')
                        .attr('data-tip', 'Toggle terminal drawer')
                        .class(styles.toolButton)
                        .on('click', () => ReviewMessage.RanCommand({ command: 'layout.bottom.toggle', input: {} }))
                        .children(h.span.class(classes(styles.toolIcon, iconMasks.panelBottom)).attr('aria-hidden', 'true')),
                      h.button
                        .attr('type', 'button')
                        .attr('data-review-panel-toggle', 'right')
                        .attr('aria-label', 'Toggle right panel')
                        .attr('data-tip', 'Toggle right panel')
                        .class(styles.toolButton)
                        .on('click', () => ReviewMessage.RanCommand({ command: 'sidebar.collapse', input: { side: 'right' } }))
                        .children(h.span.class(classes(styles.toolIcon, iconMasks.panelRight)).attr('aria-hidden', 'true')),
                    ),
                  ),
              ]
            : []),
          summaryView(h, model, diff),
          ...(diff.truncated ? [h.p.attr('data-review-truncated', '').class(styles.subtle).children('A large change: only its first files are listed.')] : []),
          h.div
            .attr('data-review-body', '')
            .class(styles.layout)
            .children(
              h.div
                .attr('data-review-side', '')
                .attr('data-open', String(model.treeOpen))
                .class(model.treeOpen ? styles.side : styles.sideClosed)
                .children(
                  h.input
                    .attr('type', 'search')
                    .attr('data-page-search', '')
                    .attr('data-review-filter', '')
                    .attr('placeholder', 'Filter files')
                    .attr('aria-label', 'Filter changed files')
                    .attr('aria-keyshortcuts', '/')
                    .attr('autocomplete', 'off')
                    .ref(FilterField)
                    .class(styles.filter)
                    .value(model.filter)
                    .on('input', ({ value }) => ReviewMessage.FilteredFiles({ query: value }))
                    .on('keydown', ({ key }) => (key === 'Escape' ? ReviewMessage.FilteredFiles({ query: '' }) : undefined)),
                  h.nav
                    .attr('data-review-tree', '')
                    .attr('aria-label', 'Changed files')
                    .children(
                      files.length === 0
                        ? noteView(h, 'no-match', diff.files.length === 0 ? 'No changed file.' : 'No file matches.')
                        : folderView(h, model, folderOf(diff.files.filter(file => shownSet.has(file.path))), ''),
                    ),
                ),
              h.div
                .attr('data-review-files', '')
                .class(styles.files)
                .onMount(RevealFile({ file: model.file, reveal: model.reveal }).pipe(Mount.map(() => Component.noop)))
                .children(
                  ...(files.length === 0
                    ? [noteView(h, 'no-file', diff.files.length === 0 ? 'No changed file.' : 'No file matches the filter.')]
                    : files.map(file => fileView(h, model, diff, file))),
                ),
            ),
        )
    )
  },
})

/** What the panel tells the shell: the one upward event an island has. */
export const ReviewEvents = IslandEvents

/** Review on Effect UI: its Commands read and write through the page's connection, provided by the island. */
export const Review = ReviewNoDeps.pipe(
  Component.provide([LoadThreadDiff.layer, Comment.layer, MarkViewed.layer, LoadImage.layer, LoadTexts.layer], { local: true }),
)

export default { component: Review, events: ReviewEvents } satisfies IslandModule
