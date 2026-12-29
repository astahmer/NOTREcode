import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams, PluginUrl } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Meta } from '@notrecode/web-plugin/identity'
import { externalLink } from '@notrecode/web-plugin/link-nodes'
import { type MarkdownRefs, markdownNodes } from '@notrecode/web-plugin/markdown'
import { prose } from '@notrecode/web-plugin/markdown-blocks'
import { pageOperations } from '@notrecode/web-plugin/page-sources'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { Refusal } from '@notrecode/web-plugin/refusal'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { slotItems } from '@notrecode/web-plugin/slot-items'
import { statusDot } from '@notrecode/web-plugin/status-dot'
import { stepTrail } from '@notrecode/web-plugin/step-trail'
import { textShimmer } from '@notrecode/web-plugin/text-shimmer'
import { PageVisibility } from '@notrecode/web-plugin/visibility'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Clock, Effect, Option, Schema, Stream } from 'effect'
import {
  type PullRequestCheck,
  type PullRequestFile,
  type PullRequestMerge,
  type PullRequestRow,
  PullRequestCheck as PullRequestCheckSchema,
  PullRequestFile as PullRequestFileSchema,
  PullRequestMerge as PullRequestMergeSchema,
  PullRequestMergeMethod,
  PullRequestRow as PullRequestRowSchema,
  vcsPullRequestGet,
  vcsPullRequestImage,
  vcsPullRequestMerge,
} from '../repository-pull-request-contracts.ts'
import { type BodyPart, pullRequestBody } from './pull-request-body.ts'
import { PullRequestUi } from './pull-request-shared.ts'

/**
 * One pull request of a repository (`repository-pull-request`, panel kind, params `root` and `number`): its title over
 * one line of facts (state, number, author, branches) and one of standing (checks, review, age), its description with its
 * pictures in place, its checks (how many passed, a bar with a part per check, then each with its duration), whether it can be merged and the merge itself, its changed files by
 * folder with added and deleted lines, and the sections other plugins contribute to `pull-request.sections`. Its forge
 * page and "Open in viewer", when the forge refs operation is served, are in the header, and a changed file opens the
 * viewer on itself. `vcs.pullRequest.get` answers every field; each picture comes through `vcs.pullRequest.image`, one
 * read each, and one that does not load stays a link to it; a read that refuses shows the operation's message and next
 * step with a copy button, and the last known pull request stays with its age while a read runs or fails. While its
 * checks run, or the forge still works out whether it merges, the open page reads it again by itself. Merging takes two
 * presses (`vcs.pullRequest.merge`), and names the commit that was on screen, so a newer push is never merged unseen.
 * Two panels keep their own pull request.
 */

export const RepositoryPullRequestMessage = UiSchema.TaggedEnum({
  Opened: { root: Schema.String, number: Schema.String },
  Loaded: {
    root: Schema.String,
    number: Schema.Int,
    row: PullRequestRowSchema,
    body: Schema.String,
    files: Schema.Array(PullRequestFileSchema),
    filesCapped: Schema.Boolean,
    checks: Schema.Array(PullRequestCheckSchema),
    merge: Schema.NullOr(PullRequestMergeSchema),
    now: Schema.Number,
  },
  Refused: { root: Schema.String, number: Schema.Int, message: Schema.String, hint: Schema.String, now: Schema.Number },
  Failed: { root: Schema.String, number: Schema.Int, message: Schema.String, now: Schema.Number },
  /** One picture of the description, ready to draw; `src` is null when it could not be read. */
  PictureRead: { root: Schema.String, number: Schema.Int, uri: Schema.String, src: Schema.NullOr(Schema.String) },
  ClickedRefresh: {},
  /** The page's own read while something is still running: nothing on screen says it, unlike a press on Refresh. */
  Followed: {},
  PickedMergeMethod: { method: Schema.String },
  ClickedMerge: {},
  ClickedCancelMerge: {},
  ConfirmedMerge: {},
  Merged: { root: Schema.String, number: Schema.Int },
  MergeRefused: { root: Schema.String, number: Schema.Int, message: Schema.String, hint: Schema.String },
  ClickedOpenInViewer: {},
  ClickedFile: { path: Schema.String },
  ClickedBack: {},
  /** What an item of `pull-request.sections` asked the page for (open a panel, run a command). */
  SlotAsked: { event: IslandEvents },
})

type RepositoryPullRequestMessage = typeof RepositoryPullRequestMessage.Type

/** The panel's params: the repository root and the pull request number, as strings the shell carries. */
export const urlParams = PluginUrl.declare({ root: Schema.String, number: Schema.String })

/** Reads the panel's `root` and `number` params once, when it opens. */
export class ReadPullRequestOpening extends Command.Service<ReadPullRequestOpening>()('repository-pull-request/ReadOpening', {
  args: {},
  success: RepositoryPullRequestMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () =>
        Effect.succeed(
          RepositoryPullRequestMessage.Opened({
            root: params['root'] ?? '',
            number: params['number'] ?? '',
          }),
        )
    }),
  )
}

/** One pull request in full, by its repository root and number. */
export class LoadPullRequestDetail extends Command.Service<LoadPullRequestDetail>()('repository-pull-request/LoadDetail', {
  args: { root: Schema.String, number: Schema.Int },
  success: RepositoryPullRequestMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ root, number }: { readonly root: string; readonly number: number }) =>
        Effect.gen(function* () {
          const answer = yield* Effect.result(client.invoke(vcsPullRequestGet, { root, number }))
          const now = yield* Clock.currentTimeMillis

          if (answer._tag === 'Success')
            return RepositoryPullRequestMessage.Loaded({
              root,
              number,
              row: answer.success.row,
              body: answer.success.body,
              files: [...answer.success.files],
              filesCapped: answer.success.filesCapped,
              checks: [...answer.success.checks],
              merge: answer.success.merge,
              now,
            })
          return Option.match(PullRequestUi.refusalOf(answer.failure), {
            onSome: refusal => RepositoryPullRequestMessage.Refused({ root, number, message: refusal.message, hint: refusal.hint, now }),
            onNone: () => RepositoryPullRequestMessage.Failed({ root, number, message: describeError(answer.failure), now }),
          })
        })
    }),
  )
}

/** Merges the pull request as the person confirmed it: this method, at the commit that was on screen. */
export class MergePullRequest extends Command.Service<MergePullRequest>()('repository-pull-request/Merge', {
  args: { root: Schema.String, number: Schema.Int, method: PullRequestMergeMethod, headCommit: Schema.NullOr(Schema.String) },
  success: RepositoryPullRequestMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({
        root,
        number,
        method,
        headCommit,
      }: {
        readonly root: string
        readonly number: number
        readonly method: PullRequestMergeMethod
        readonly headCommit: string | null
      }) =>
        client.invoke(vcsPullRequestMerge, { root, number, method, confirm: true, ...(headCommit === null ? {} : { headCommit }) }).pipe(
          Effect.match({
            onSuccess: () => RepositoryPullRequestMessage.Merged({ root, number }),
            onFailure: failure =>
              Option.match(PullRequestUi.refusalOf(failure), {
                onSome: ({ message, hint }) => RepositoryPullRequestMessage.MergeRefused({ root, number, message, hint }),
                onNone: () =>
                  RepositoryPullRequestMessage.MergeRefused({
                    root,
                    number,
                    message: describeError(failure),
                    hint: 'Refresh first: the state above says whether it merged.',
                  }),
              }),
          }),
        )
    }),
  )
}

/** One picture of the description, by the address it writes: the page loads none from another site itself. */
export class LoadPullRequestPicture extends Command.Service<LoadPullRequestPicture>()('repository-pull-request/LoadPicture', {
  args: { root: Schema.String, number: Schema.Int, uri: Schema.String },
  success: RepositoryPullRequestMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ root, number, uri }: { readonly root: string; readonly number: number; readonly uri: string }) =>
        client.invoke(vcsPullRequestImage, { root, url: uri }).pipe(
          Effect.map(picture => `data:${picture.mediaType};base64,${picture.base64}`),
          // Why it is missing is no news on a page whose text reads without it: the picture stays a link.
          Effect.orElseSucceed(() => null),
          Effect.map(src => RepositoryPullRequestMessage.PictureRead({ root, number, uri, src })),
        )
    }),
  )
}

/** A description with more pictures than this shows the rest as links. */
const maxPictures = 30

/** How often the open page reads again while something still runs: about what a forge's own page does. */
const followEvery = '15 seconds'

/** A folder with its files open is easy to scan up to here; past it every folder starts folded. */
const maxFilesUnfolded = 40

const styles = {
  detail: css.class({ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }),
  facts: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  meta: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', margin: 0, color: 'fg-muted', fontSize: 'sm', minWidth: 0 }),
  state: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    color: 'fg',
    fontWeight: 'medium',
    '&[data-state="open"] > :first-child': { color: 'success-ink' },
    '&[data-state="merged"] > :first-child': { color: 'accent' },
    '&[data-state="closed"] > :first-child': { color: 'danger-ink' },
    '&[data-state="draft"] > :first-child': { color: 'fg-muted' },
  }),
  number: css.class({ fontVariantNumeric: 'tabular-nums' }),
  branches: css.class({ minWidth: 0, overflowWrap: 'anywhere' }),
  branch: css.class({ fontFamily: 'mono', fontSize: 'xs', color: 'fg' }),
  standing: css.class({ minWidth: 0, overflowWrap: 'anywhere' }),
  action: css.class({ textDecorationLine: 'none', phone: { minHeight: '44px' } }),
  body: css.class({
    color: 'fg',
    fontSize: 'md',
    overflowWrap: 'anywhere',
    minWidth: 0,
    maxWidth: '72ch',
    // A table of pictures (Before | After) is read side by side: it takes the column's width and its pictures share it.
    // Below the smallest width a picture still reads at, the table scrolls like every other one.
    '& table:has(img)': { width: '100%', overflowWrap: 'break-word' },
    '& :is(td, th):has(img)': { minWidth: '140px', phone: { minWidth: '110px' } },
    // The frame's fade stays inside the last cell's padding, so it never dims the edge of a picture that fits.
    '& div:has(> div > table img)::after': { width: '10px' },
  }),
  empty: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  fold: css.class({ minWidth: 0 }),
  foldSummary: css.class({
    cursor: 'pointer',
    width: 'fit-content',
    maxWidth: '100%',
    color: 'fg-muted',
    fontSize: 'sm',
    fontWeight: 'medium',
    overflowWrap: 'anywhere',
    _hover: { color: 'fg' },
    phone: { paddingBlock: 1.5 },
  }),
  foldBody: css.class({ paddingTop: 1, paddingLeft: 2 }),
  picture: css.class({
    display: 'inline-block',
    maxWidth: '100%',
    verticalAlign: 'top',
    borderRadius: 'sm',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
  pictureImage: css.class({
    display: 'block',
    boxSizing: 'border-box',
    maxWidth: '100%',
    height: 'auto',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
  }),
  pictureWait: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  sectionHead: css.class({
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 1,
    flexWrap: 'wrap',
    margin: 0,
    minWidth: 0,
  }),
  sectionTitle: css.class({ margin: 0, color: 'fg', fontSize: 'md', fontWeight: 'semibold' }),
  sectionNote: css.class({ color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  unknown: css.class({ color: 'fg-subtle' }),
  list: css.class({ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', minWidth: 0 }),
  item: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    paddingBlock: 0.75,
    minWidth: 0,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    phone: { minHeight: '44px' },
  }),
  itemGrow: css.class({ flex: '1 1 0', minWidth: 0, overflowWrap: 'anywhere' }),
  counts: css.class({
    display: 'inline-flex',
    justifyContent: 'flex-end',
    gap: 1,
    flex: 'none',
    fontFamily: 'mono',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    // Added and deleted lines keep their own column down the list, whatever their digits.
    '& > *': { minWidth: '5ch', textAlign: 'right' },
  }),
  added: css.class({ color: 'success-ink' }),
  removed: css.class({ color: 'danger-ink' }),
  checkSummary: css.class({
    display: 'flex',
    alignItems: 'baseline',
    flexWrap: 'wrap',
    columnGap: 1.5,
    rowGap: 0.25,
    margin: 0,
    color: 'fg-muted',
    fontSize: 'xs',
  }),
  checkPassed: css.class({ color: 'fg-muted', fontSize: 'md' }),
  checkCount: css.class({ color: 'fg', fontSize: 'xl', fontWeight: 'semibold', fontVariantNumeric: 'tabular-nums' }),
  checkBar: css.class({ display: 'flex', gap: 0.25, height: '8px', marginBlock: 0.5, minWidth: 0 }),
  checkPart: css.class({
    flex: '1 1 0',
    minWidth: '2px',
    borderRadius: 'xs',
    backgroundColor: 'border-strong',
    '&[data-look="passing"]': { backgroundColor: 'success' },
    '&[data-look="failing"]': { backgroundColor: 'danger' },
    // Striped, so a check still running reads apart from a settled one without its colour.
    '&[data-look="running"]': {
      backgroundColor: 'warning-subtle',
      $raw: { backgroundImage: 'repeating-linear-gradient(115deg, var(--notre-color-warning) 0 6px, transparent 6px 10px)' },
    },
  }),
  checkGlyph: css.class({
    color: 'fg-muted',
    '&[data-look="passing"]': { color: 'success-ink' },
    '&[data-look="failing"]': { color: 'danger-ink' },
    '&[data-look="running"]': { color: 'warning-ink' },
  }),
  checkName: css.class({ color: 'fg', fontSize: 'sm', overflowWrap: 'anywhere' }),
  checkFailed: css.class({ fontWeight: 'semibold' }),
  checkLink: css.class({ textDecorationLine: 'underline', textDecorationColor: 'border-strong', textUnderlineOffset: '2px' }),
  checkState: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  checkFailing: css.class({ color: 'danger-ink' }),
  checkRunning: css.class({ color: 'warning-ink' }),
  checkDuration: css.class({ color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  notice: css.class({ margin: 0, paddingBlock: 1 }),
  status: css.class({ display: 'inline-grid', placeItems: 'center', width: '16px', height: '16px', flex: 'none' }),
  folders: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0, marginInlineStart: '-4px', marginInlineEnd: '-4px' }),
  folder: css.class({ minWidth: 0, '&[open] > summary > :first-child': { transform: 'rotate(90deg)' } }),
  folderHead: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    minHeight: '32px',
    paddingInline: 0.5,
    borderRadius: 'sm',
    color: 'fg-muted',
    cursor: 'pointer',
    listStyle: 'none',
    '&::-webkit-details-marker': { display: 'none' },
    _hover: { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
  }),
  folderPath: css.class({ flex: '1 1 0', minWidth: 0, fontFamily: 'mono', fontSize: 'xs', overflowWrap: 'anywhere' }),
  folderCount: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  files: css.class({
    listStyle: 'none',
    margin: 0,
    padding: 0,
    paddingLeft: 3,
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    phone: { paddingLeft: 1.5 },
  }),
  file: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    boxSizing: 'border-box',
    width: '100%',
    minWidth: 0,
    minHeight: '30px',
    margin: 0,
    paddingBlock: 0.25,
    paddingInline: 0.5,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'left',
    phone: { minHeight: '44px' },
  }),
  filePress: css.class({ cursor: 'pointer', _hover: { backgroundColor: 'bg-hover' } }),
  fileName: css.class({ flex: '1 1 0', minWidth: 0, fontSize: 'sm', overflowWrap: 'anywhere' }),
  letter: css.class({
    width: '16px',
    flex: 'none',
    textAlign: 'center',
    fontFamily: 'mono',
    fontSize: 'xs',
    color: 'fg-muted',
    '&[data-status="A"]': { color: 'success-ink' },
    '&[data-status="D"]': { color: 'danger-ink' },
    '&[data-status="R"]': { color: 'accent' },
  }),
  mergeLine: css.class({ display: 'flex', alignItems: 'flex-start', gap: 1, margin: 0, color: 'fg', fontSize: 'sm', minWidth: 0 }),
  mergeDot: css.class({ display: 'inline-grid', placeItems: 'center', width: '16px', height: '20px', flex: 'none' }),
  mergeActions: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, paddingTop: 0.5, minWidth: 0 }),
  slot: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
}

/** How a check reads on the page: a pending one that has not started is not running. */
type CheckLook = 'failing' | 'running' | 'unknown' | 'not started' | 'passing'

const checkLook = (check: PullRequestCheck): CheckLook => {
  if (check.state !== 'pending') return check.state
  return check.startedAt === null ? 'not started' : 'running'
}

const checkGlyphs = {
  failing: stepTrail.glyph.failed,
  running: stepTrail.glyph.in_progress,
  unknown: stepTrail.glyph.skipped,
  'not started': stepTrail.glyph.pending,
  passing: stepTrail.glyph.completed,
} satisfies Record<CheckLook, string>

const checkDuration = (check: PullRequestCheck, now: number): string => {
  if (checkLook(check) === 'not started') return ''
  if (check.startedAt === null) return 'duration unknown'
  if (check.completedAt !== null) return TextKit.duration({ millis: check.completedAt - check.startedAt })
  return check.state === 'pending' ? `${TextKit.duration({ millis: Math.max(0, now - check.startedAt) })} so far` : 'duration unknown'
}

const statusLetter = (status: string): string => {
  const lower = status.toLowerCase()
  if (lower === 'modified' || lower === 'changed') return 'M'
  if (lower === 'added' || lower === 'new') return 'A'
  if (lower === 'removed' || lower === 'deleted') return 'D'
  if (lower === 'renamed') return 'R'
  if (lower === 'copied') return 'C'
  return status === '' ? '?' : status.slice(0, 1).toUpperCase()
}

const linesOf = (file: PullRequestFile): { readonly additions: number; readonly deletions: number } | null =>
  file.additions !== null && file.deletions !== null ? { additions: file.additions, deletions: file.deletions } : null

type Lines = { readonly additions: number; readonly deletions: number }

const sumOf = (files: ReadonlyArray<PullRequestFile>): Lines | null => {
  const known = files.map(linesOf).filter(lines => lines !== null)
  return known.length < files.length
    ? null
    : { additions: known.reduce((sum, lines) => sum + lines.additions, 0), deletions: known.reduce((sum, lines) => sum + lines.deletions, 0) }
}

/** The whole pull request's lines: the forge's own count, else the files' sum when every file is listed and counted. */
const totalsOf = (row: PullRequestRow, files: ReadonlyArray<PullRequestFile>, capped: boolean): Lines | null => {
  if (row.additions !== null && row.deletions !== null) return { additions: row.additions, deletions: row.deletions }
  return capped ? null : sumOf(files)
}

/** The changed files under the folder each is in, in the order the forge lists them. */
const foldersOf = (files: ReadonlyArray<PullRequestFile>) => {
  const folders = new Map<string, Array<{ readonly name: string; readonly file: PullRequestFile }>>()
  for (const file of files) {
    const cut = file.path.lastIndexOf('/')
    const folder = cut === -1 ? '' : file.path.slice(0, cut)
    const held = folders.get(folder) ?? []
    held.push({ name: file.path.slice(cut + 1), file })
    folders.set(folder, held)
  }
  return [...folders].map(([folder, entries]) => ({ folder, entries }))
}

const countCell = <M>(h: Html.H<M>, marker: string | undefined, lines: Lines | null) => {
  const cell =
    lines === null
      ? h.span.class(classes(styles.counts, styles.unknown)).children('lines unknown')
      : h.span
          .class(styles.counts)
          .children(
            h.span.class(styles.added).children(lines.additions === 0 ? '' : `+${lines.additions}`),
            h.span.class(styles.removed).children(lines.deletions === 0 ? '' : `−${lines.deletions}`),
          )
  return marker === undefined ? cell : cell.attr(marker, '')
}

type View = Html.H<RepositoryPullRequestMessage>

const Picture = Schema.Struct({
  uri: Schema.String,
  /** The page the description links the picture to; null when it links to none. */
  href: Schema.NullOr(Schema.String),
  /** Ready to draw; null while it is read and after it failed. */
  src: Schema.NullOr(Schema.String),
  failed: Schema.Boolean,
})
type Picture = typeof Picture.Type

/** The pictures of a description just read: the ones already drawn stay, and every other one is asked for. */
const picturesFor = (body: string, known: ReadonlyArray<Picture>) => {
  const pictures = pullRequestBody(body)
    .pictures.slice(0, maxPictures)
    .map(({ uri, href }) => ({ uri, href, src: known.find(picture => picture.uri === uri)?.src ?? null, failed: false }))
  const pending = new Set(known.flatMap(picture => (picture.src === null && !picture.failed ? [picture.uri] : [])))
  return { pictures, wanted: pictures.filter(picture => picture.src === null && !pending.has(picture.uri)).map(picture => picture.uri) }
}

/** Where a picture opens: an address GitLab writes from its project's root is one on the pull request's own host. */
const pictureHref = (picture: Pick<Picture, 'uri' | 'href'>, url: string): string => {
  const address = picture.href ?? picture.uri
  return address.startsWith('/uploads/') ? `${url.replace(/\/-\/.*$/u, '')}${address}` : address
}

/** The description's pictures drawn in place, each a link to its own page; what is not a picture here stays a link or its label. */
const bodyRefs = (h: View, row: PullRequestRow, pictures: ReadonlyArray<Picture>): MarkdownRefs<RepositoryPullRequestMessage> => ({
  breaks: true,
  remoteEmbeds: true,
  token: () => null,
  image: (image, shown) => {
    const link = externalLink(h, image.uri, shown)
    return link === null ? shown : [link]
  },
  embed: ({ kind, uri, name, alt }) => {
    const words = alt === '' ? name : alt
    const picture = kind === 'image' ? pictures.find(each => each.uri === uri) : undefined
    const href = pictureHref(picture ?? { uri, href: null }, row.url)
    if (picture !== undefined && picture.src === null && !picture.failed)
      return [h.span.attr('data-pull-request-picture', 'reading').class(styles.pictureWait).children(`Reading the picture ${words}…`)]
    if (picture === undefined || picture.src === null) return [externalLink(h, href, [words]) ?? words]
    return [
      h.a
        .attr('data-pull-request-picture', 'shown')
        .attr('href', href)
        .attr('target', '_blank')
        .attr('rel', 'noopener noreferrer')
        .class(styles.picture)
        .children(h.img.attr('src', picture.src).attr('alt', words).class(styles.pictureImage)),
    ]
  },
})

const bodyParts = (
  h: View,
  parts: ReadonlyArray<BodyPart>,
  refs: MarkdownRefs<RepositoryPullRequestMessage>,
  at = 'body',
): ReturnType<typeof markdownNodes<RepositoryPullRequestMessage>> =>
  parts.flatMap<ReturnType<typeof markdownNodes<RepositoryPullRequestMessage>>[number]>((part, index) => {
    const key = `${at}.${index}`
    if (part._tag === 'Markdown') return [...markdownNodes(h, part.text, { ...refs, key })]
    const fold = h.details.key(key).attr('data-pull-request-fold', '').class(styles.fold)
    return [
      (part.open ? fold.attr('open', '') : fold).children(
        h.summary.class(styles.foldSummary).children(part.summary),
        h.div.class(classes(prose, styles.foldBody)).children(...bodyParts(h, part.parts, refs, key)),
      ),
    ]
  })

const stateOf = (row: PullRequestRow) => {
  if (row.state === 'merged') return { id: 'merged', word: 'Merged' }
  if (row.state === 'closed') return { id: 'closed', word: 'Closed' }
  return row.draft ? { id: 'draft', word: 'Draft' } : { id: 'open', word: 'Open' }
}

/** What needs a look first. */
const checkLooks: ReadonlyArray<CheckLook> = ['failing', 'running', 'unknown', 'not started', 'passing']
/** The bar fills from its start: what passed, then what did not. */
const barLooks: ReadonlyArray<CheckLook> = ['passing', 'failing', 'running', 'unknown', 'not started']
/** Past this many, passing checks fold into one line: what needs a look is never below a page of green. */
const maxPassingShown = 5
/** Past this many, the bar has one part per state, as wide as its count: a part per check would be a hair on a phone. */
const maxCheckParts = 40

const checkStateClass = (look: CheckLook): string => {
  if (look === 'failing') return classes(styles.checkState, styles.checkFailing)
  return look === 'running' ? classes(styles.checkState, textShimmer) : styles.checkState
}

const checkRow = (h: View, check: PullRequestCheck, index: number, now: number) => {
  const name = check.name === '' ? '(unnamed check)' : check.name
  const look = checkLook(check)
  const nameClass = look === 'failing' ? classes(styles.checkName, styles.checkFailed) : styles.checkName
  return h.li
    .key(`${check.name}:${index}`)
    .attr('data-pull-request-check', check.name)
    .class(styles.item)
    .children(
      h.span
        .attr('aria-hidden', 'true')
        .class(styles.status)
        .children(h.span.attr('data-look', look).class(classes(checkGlyphs[look], styles.checkGlyph))),
      h.span
        .class(styles.itemGrow)
        .children(
          check.url === null
            ? h.span.class(nameClass).children(name)
            : h.a
                .attr('href', check.url)
                .attr('target', '_blank')
                .attr('rel', 'noopener noreferrer')
                .class(classes(nameClass, styles.checkLink))
                .children(name),
          ' ',
          h.span.class(checkStateClass(look)).children(look),
        ),
      h.span.class(styles.checkDuration).children(checkDuration(check, now)),
    )
}

/** How many checks passed, in words with what is left beside them, over a bar that shows the same counts. */
const checksProgress = (h: View, checks: ReadonlyArray<PullRequestCheck>) => {
  const counts = barLooks.map(look => ({ look, count: checks.filter(check => checkLook(check) === look).length })).filter(({ count }) => count > 0)
  const passed = counts.find(({ look }) => look === 'passing')?.count ?? 0
  const parts = checks.length > maxCheckParts ? counts : counts.flatMap(({ look, count }) => Array.from({ length: count }, () => ({ look, count: 1 })))
  const tones = new Map<CheckLook, string>([
    ['failing', styles.checkFailing],
    ['running', styles.checkRunning],
  ])
  return [
    h.p
      .attr('data-pull-request-ci-summary', '')
      .class(styles.checkSummary)
      .children(
        h.span.class(styles.checkPassed).children(h.span.class(styles.checkCount).children(`${passed} of ${checks.length}`), ' passed'),
        ...counts
          .filter(({ look }) => look !== 'passing')
          .flatMap(({ look, count }) => [' ', h.span.class(tones.get(look) ?? '').children(`${count} ${look}`)]),
      ),
    h.div
      .attr('data-pull-request-ci-bar', '')
      .attr('aria-hidden', 'true')
      .class(styles.checkBar)
      .children(
        ...parts.map(({ look, count }, index) =>
          h.span
            .key(`${look}:${index}`)
            .attr('data-pull-request-ci-part', look)
            .attr('data-look', look)
            .style({ flexGrow: `${count}` })
            .class(styles.checkPart),
        ),
      ),
  ]
}

const checksView = (h: View, row: PullRequestRow, checks: ReadonlyArray<PullRequestCheck>, now: number, followed: boolean) => {
  const sorted = checks.toSorted((left, right) => checkLooks.indexOf(checkLook(left)) - checkLooks.indexOf(checkLook(right)))
  const passing = sorted.filter(check => check.state === 'passing')
  const folded = passing.length > maxPassingShown
  const shown = folded ? sorted.filter(check => check.state !== 'passing') : sorted
  return h.div
    .attr('data-pull-request-ci', row.checks)
    .class(styles.section)
    .children(
      h.div
        .class(styles.sectionHead)
        .children(
          h.h2.class(styles.sectionTitle).children('Checks'),
          followed && checks.length > 0 ? h.span.attr('data-pull-request-ci-live', '').class(styles.sectionNote).children('updates by itself') : [],
        ),
      ...(checks.length === 0
        ? [
            h.p
              .attr('data-pull-request-ci-empty', '')
              .class(styles.empty)
              .children(
                row.checks === 'none'
                  ? 'No check runs on this pull request.'
                  : `${PullRequestUi.forgeName(row.url)} did not list its checks: its page has them.`,
              ),
          ]
        : checksProgress(h, checks)),
      shown.length === 0 ? [] : h.ul.class(styles.list).children(...shown.map((check, index) => checkRow(h, check, index, now))),
      folded
        ? h.details
            .attr('data-pull-request-passing', '')
            .class(styles.fold)
            .children(
              h.summary.class(styles.foldSummary).children(`${passing.length} passing checks`),
              h.ul.class(styles.list).children(...passing.map((check, index) => checkRow(h, check, index, now))),
            )
        : [],
    )
}

const mergeWords = {
  merge: { label: 'Merge', option: 'Merge commit', does: 'every commit is kept, under a merge commit' },
  squash: { label: 'Squash and merge', option: 'Squash into one commit', does: 'its commits become one' },
  rebase: { label: 'Rebase and merge', option: 'Rebase its commits', does: 'its commits are replayed on top, without a merge commit' },
} satisfies Record<PullRequestMergeMethod, { readonly label: string; readonly option: string; readonly does: string }>

/** The method a merge uses: the one picked while the repository allows it, else the one it offers first. */
const methodOf = (merge: PullRequestMerge, picked: PullRequestMergeMethod | null): PullRequestMergeMethod | null =>
  picked !== null && merge.methods.includes(picked) ? picked : (merge.methods[0] ?? null)

/** `unknown` may be tried: the forge is the one that refuses, with its reason. */
const canMerge = (merge: PullRequestMerge | null): merge is PullRequestMerge => merge !== null && (merge.state === 'ready' || merge.state === 'unknown')

const mergeStanding = (row: PullRequestRow, merge: PullRequestMerge) => {
  if (merge.state === 'blocked') return { tone: statusDot.warning, words: merge.reason ?? 'It cannot be merged yet.' }
  if (merge.state === 'checking') return { tone: statusDot.live, words: `${PullRequestUi.forgeName(row.url)} is still working out whether it can be merged.` }
  if (merge.state === 'unknown')
    return { tone: statusDot.unknown, words: `${PullRequestUi.forgeName(row.url)} did not say whether it can be merged: trying tells.` }
  if (row.checks === 'failing') return { tone: statusDot.warning, words: 'It can be merged, but a check that is not required fails.' }
  if (row.checks === 'pending') return { tone: statusDot.warning, words: 'It can be merged, but some checks are still running.' }
  return { tone: statusDot.success, words: `Ready to merge into ${row.base}.` }
}

const mergeView = (h: View, model: RepositoryPullRequestModel, row: PullRequestRow, merge: PullRequestMerge) => {
  const standing = mergeStanding(row, merge)
  const method = methodOf(merge, model.method)
  const offered = method !== null && canMerge(merge) && pageOperations.serves([vcsPullRequestMerge.id])
  const words = method === null ? null : mergeWords[method]
  return h.div
    .attr('data-pull-request-merge', merge.state)
    .class(styles.section)
    .children(
      h.h2.class(styles.sectionTitle).children('Merge'),
      h.p
        .attr('data-pull-request-merge-standing', '')
        .class(styles.mergeLine)
        .children(
          h.span.attr('aria-hidden', 'true').class(styles.mergeDot).children(h.span.class(standing.tone)),
          h.span.class(styles.itemGrow).children(standing.words),
        ),
      model.mergeProblem === null ? [] : h.div.attr('data-pull-request-merge-problem', '').class(styles.notice).children(Refusal.view(h, model.mergeProblem)),
      !offered || words === null || method === null
        ? []
        : model.confirming || model.merging
          ? [
              h.p
                .attr('data-pull-request-merge-asks', '')
                .class(styles.empty)
                .children(`Merge #${row.number} into ${row.base}: ${words.does}. Everyone with the repository gets it, and it cannot be undone from here.`),
              h.div.class(styles.mergeActions).children(
                Button(h, { props: { type: 'button', disabled: model.merging }, onPress: RepositoryPullRequestMessage.ConfirmedMerge() })
                  .attr('data-pull-request-merge-confirm', '')
                  .class(buttonClasses.primarySm)
                  .children(model.merging ? 'Merging…' : `Confirm: ${words.label.toLowerCase()}`),
                Button(h, { props: { type: 'button', disabled: model.merging }, onPress: RepositoryPullRequestMessage.ClickedCancelMerge() })
                  .attr('data-pull-request-merge-cancel', '')
                  .class(buttonClasses.secondarySm)
                  .children('Cancel'),
              ),
            ]
          : h.div.class(styles.mergeActions).children(
              Button(h, { props: { type: 'button' }, onPress: RepositoryPullRequestMessage.ClickedMerge() })
                .attr('data-pull-request-merge-press', '')
                .class(buttonClasses.primarySm)
                .children(words.label),
              merge.methods.length < 2
                ? []
                : SelectField(h, {
                    key: 'merge-method',
                    props: {
                      id: 'pull-request-merge-method',
                      label: 'How to merge',
                      value: method,
                      options: merge.methods.map(each => ({ value: each, label: mergeWords[each].option })),
                    },
                    onEmit: ({ value }) => RepositoryPullRequestMessage.PickedMergeMethod({ method: value }),
                  }),
            ),
    )
}

const statusWord = new Map([
  ['M', 'modified'],
  ['A', 'added'],
  ['D', 'deleted'],
  ['R', 'renamed'],
  ['C', 'copied'],
])
const wordOf = (letter: string, status: string): string => statusWord.get(letter) ?? (status || 'unknown')

const fileRow = (h: View, { name, file }: { readonly name: string; readonly file: PullRequestFile }, opens: boolean) => {
  const letter = statusLetter(file.status)
  const cells = [
    h.span
      .attr('data-status', letter)
      .attr('data-tip', wordOf(letter, file.status))
      .attr('role', 'img')
      .attr('aria-label', wordOf(letter, file.status))
      .class(styles.letter)
      .children(letter),
    h.span.class(styles.fileName).children(name),
    countCell(h, undefined, linesOf(file)),
  ]
  return h.li
    .key(file.path)
    .attr('data-pull-request-file', file.path)
    .children(
      opens
        ? Button(h, { props: { type: 'button' }, onPress: RepositoryPullRequestMessage.ClickedFile({ path: file.path }) })
            .attr('data-pull-request-file-open', file.path)
            .class(classes(styles.file, styles.filePress))
            .children(...cells)
        : h.div.class(styles.file).children(...cells),
    )
}

const filesView = (h: View, model: RepositoryPullRequestModel, row: PullRequestRow, opens: boolean) => {
  const count = model.files.length
  const heading = count === 0 ? (model.filesCapped ? 'Changed files' : 'No files changed') : `${count} file${count === 1 ? '' : 's'}`
  const open = count <= maxFilesUnfolded
  return h.div.class(styles.section).children(
    h.div
      .class(styles.sectionHead)
      .children(
        h.h2.class(styles.sectionTitle).children(heading),
        countCell(h, 'data-pull-request-detail-lines', totalsOf(row, model.files, model.filesCapped)),
      ),
    model.filesCapped ? h.p.attr('data-pull-request-files-capped', '').class(styles.sectionNote).children('The first 100 files; more exist.') : [],
    count === 0
      ? []
      : h.div.class(styles.folders).children(
          ...foldersOf(model.files).map(({ folder, entries }) => {
            const fold = h.details.key(`folder:${folder}`).attr('data-pull-request-folder', folder).class(styles.folder)
            return (open ? fold.attr('open', '') : fold).children(
              h.summary
                .class(styles.folderHead)
                .children(
                  h.span.class(iconMasks.chevron).attr('aria-hidden', 'true'),
                  h.span.class(iconMasks.folder).attr('aria-hidden', 'true'),
                  h.span.class(styles.folderPath).children(folder === '' ? 'Repository root' : folder),
                  h.span.class(styles.folderCount).children(`${entries.length} file${entries.length === 1 ? '' : 's'}`),
                ),
              h.ul.class(styles.files).children(...entries.map(entry => fileRow(h, entry, opens))),
            )
          }),
        ),
  )
}

const factsView = (h: View, row: PullRequestRow, readAge: string | null) => {
  const state = stateOf(row)
  const dot = () => h.span.class(Meta.sep).attr('aria-hidden', 'true').children('·')
  return h.div.class(styles.facts).children(
    h.div.class(styles.meta).children(
      ...Meta.join(
        [
          h.span
            .attr('data-pull-request-state', state.id)
            .attr('data-state', state.id)
            .class(styles.state)
            .children(h.span.class(state.id === 'merged' ? iconMasks.merge : iconMasks.pullRequest).attr('aria-hidden', 'true'), state.word),
          h.span.attr('data-pull-request-detail-number', '').class(styles.number).children(`#${row.number}`),
          h.span.attr('data-pull-request-detail-author', '').children(row.author ?? 'author unknown'),
          h.span
            .attr('data-pull-request-detail-branches', '')
            .class(styles.branches)
            .children(h.span.class(styles.branch).children(row.head), ' into ', h.span.class(styles.branch).children(row.base)),
        ],
        dot,
      ),
    ),
    h.div
      .class(styles.meta)
      .children(
        ...Meta.join(
          [
            h.span.attr('data-pull-request-checks', '').attr('data-state', row.checks).class(styles.standing).children(PullRequestUi.checksText(row)),
            readAge === null ? null : h.span.attr('data-pull-request-read-age', '').children(`Read ${readAge}`),
          ],
          dot,
        ),
      ),
  )
}

const RepositoryPullRequestModel = Schema.Struct({
  root: Schema.String,
  number: Schema.Int,
  opened: Schema.Boolean,
  loading: Schema.Boolean,
  row: Schema.NullOr(PullRequestRowSchema),
  body: Schema.String,
  pictures: Schema.Array(Picture),
  files: Schema.Array(PullRequestFileSchema),
  filesCapped: Schema.Boolean,
  checks: Schema.Array(PullRequestCheckSchema),
  merge: Schema.NullOr(PullRequestMergeSchema),
  /** The merge method picked here; null follows the one the repository offers first. */
  method: Schema.NullOr(PullRequestMergeMethod),
  /** Merge was pressed once: the page says what it does and asks for the second press. */
  confirming: Schema.Boolean,
  merging: Schema.Boolean,
  mergeProblem: Schema.NullOr(PullRequestUi.Problem),
  loadedAt: Schema.NullOr(Schema.Int),
  now: Schema.Number,
  problem: Schema.NullOr(PullRequestUi.Problem),
})

type RepositoryPullRequestModel = typeof RepositoryPullRequestModel.Type

/** No merge under way: what a panel starts with, and what another pull request in it starts from. */
const noMerge = { merge: null, method: null, confirming: false, merging: false, mergeProblem: null } as const

/** Whether the open page reads again by itself: only while an answer is still to come, and never over a failed read. */
const follows = (model: RepositoryPullRequestModel): boolean =>
  model.row?.state === 'open' &&
  model.problem === null &&
  !model.merging &&
  (model.row.checks === 'pending' || model.checks.some(check => check.state === 'pending') || model.merge?.state === 'checking')

const isMethod = Schema.is(PullRequestMergeMethod)

const following = PageVisibility.rereads(followEvery).pipe(Stream.map(() => RepositoryPullRequestMessage.Followed()))

const RepositoryPullRequestDef = Html.component({
  name: 'RepositoryPullRequest',
  model: RepositoryPullRequestModel,
  message: RepositoryPullRequestMessage,
  events: IslandEvents,
})

export const RepositoryPullRequestNoDeps = RepositoryPullRequestDef.make({
  init: $ =>
    $.set({
      root: '',
      number: 0,
      opened: false,
      loading: false,
      row: null,
      body: '',
      pictures: [],
      files: [],
      filesCapped: false,
      checks: [],
      ...noMerge,
      loadedAt: null,
      now: 0,
      problem: null,
    }).run(ReadPullRequestOpening.make()),
  update: {
    Opened: ($, { root, number }) => {
      const parsed = /^\d+$/u.test(number) ? Number(number) : 0
      const valid = root.trim() !== '' && parsed > 0
      const next = $.evolve({
        root: root.trim(),
        number: parsed,
        opened: true,
        loading: valid,
        row: null,
        body: '',
        pictures: [],
        files: [],
        filesCapped: false,
        checks: [],
        ...noMerge,
        loadedAt: null,
        problem: null,
      })
      return valid ? next.run(LoadPullRequestDetail.make({ root: root.trim(), number: parsed })) : next.evolve({ loading: false })
    },
    Loaded: ($, { root, number, row, body, files, filesCapped, checks, merge, now }) => {
      if (root !== $.model.root || number !== $.model.number) return $.evolve({})
      const { pictures, wanted } = picturesFor(body, $.model.pictures)
      // The second press answers for what was on screen at the first one: new commits ask for a new look.
      const moved = $.model.confirming && $.model.row !== null && $.model.row.headCommit !== row.headCommit
      return $.evolve({
        loading: false,
        row,
        body,
        pictures,
        files: [...files],
        filesCapped,
        checks: [...checks],
        merge,
        confirming: $.model.confirming && !moved && canMerge(merge),
        ...(moved ? { mergeProblem: { message: 'New commits arrived, so nothing was merged.', hint: 'Look at them, then press Merge again.' } } : {}),
        loadedAt: now,
        now,
        problem: null,
      }).run(...wanted.map(uri => LoadPullRequestPicture.make({ root, number, uri })))
    },
    PictureRead: ($, { root, number, uri, src }) =>
      root !== $.model.root || number !== $.model.number
        ? $.evolve({})
        : $.evolve({ pictures: $.model.pictures.map(picture => (picture.uri === uri ? { ...picture, src, failed: src === null } : picture)) }),
    Refused: ($, { root, number, message, hint, now }) =>
      root !== $.model.root || number !== $.model.number ? $.evolve({}) : $.evolve({ loading: false, now, problem: { message, hint } }),
    Failed: ($, { root, number, message, now }) =>
      root !== $.model.root || number !== $.model.number ? $.evolve({}) : $.evolve({ loading: false, now, problem: { message, hint: '' } }),
    ClickedRefresh: $ => {
      if ($.model.root === '' || $.model.number <= 0) return $.evolve({})
      return $.evolve({ loading: true, problem: null, mergeProblem: null }).run(LoadPullRequestDetail.make({ root: $.model.root, number: $.model.number }))
    },
    Followed: $ => (follows($.model) && !$.model.loading ? $.run(LoadPullRequestDetail.make({ root: $.model.root, number: $.model.number })) : $.evolve({})),
    PickedMergeMethod: ($, { method }) => (isMethod(method) ? $.evolve({ method }) : $.evolve({})),
    ClickedMerge: $ => (canMerge($.model.merge) ? $.evolve({ confirming: true, mergeProblem: null }) : $.evolve({})),
    ClickedCancelMerge: $ => ($.model.merging ? $.evolve({}) : $.evolve({ confirming: false })),
    ConfirmedMerge: $ => {
      const { root, number, row, merge, confirming, merging } = $.model
      const method = canMerge(merge) ? methodOf(merge, $.model.method) : null
      if (row === null || method === null || !confirming || merging) return $.evolve({})
      return $.evolve({ merging: true, mergeProblem: null }).run(MergePullRequest.make({ root, number, method, headCommit: row.headCommit }))
    },
    Merged: ($, { root, number }) => {
      if (root !== $.model.root || number !== $.model.number) return $.evolve({})
      const row = $.model.row
      return $.evolve({ ...noMerge, loading: true, row: row === null ? null : { ...row, state: 'merged' as const } }).run(
        LoadPullRequestDetail.make({ root, number }),
      )
    },
    // What refused it is news about the pull request too: it is read again under the reason.
    MergeRefused: ($, { root, number, message, hint }) =>
      root !== $.model.root || number !== $.model.number
        ? $.evolve({})
        : $.evolve({ merging: false, confirming: false, loading: true, mergeProblem: { message, hint } }).run(LoadPullRequestDetail.make({ root, number })),
    ClickedOpenInViewer: $ => {
      const row = $.model.row
      if (row === null) return $.evolve({})
      return $.evolve({}).emit(
        IslandEvents.RunCommand({
          command: 'codeviewer.open',
          input: { source: { _tag: 'PullRequest', root: $.model.root, number: row.number } },
        }),
      )
    },
    ClickedFile: ($, { path }) =>
      $.emit(
        IslandEvents.RunCommand({
          command: 'codeviewer.open',
          input: { source: { _tag: 'PullRequest', root: $.model.root, number: $.model.number }, path },
        }),
      ),
    ClickedBack: $ => $.emit(IslandEvents.RunCommand({ command: 'history.back', input: {} })),
    SlotAsked: ($, { event }) => $.emit(event),
  },
  subscriptions: $ => [follows($.model) ? Subscription.make('following', following) : false],
  view: (h, model) => {
    const row = model.row
    const valid = model.root !== '' && model.number > 0
    const canOpenViewer = pageOperations.serves(['vcs.pullRequest.refs'])
    const problem = model.problem
    const parts = pullRequestBody(model.body).parts
    return h.section
      .attr('id', 'repository-pull-request-panel')
      .attr('data-panel-page', '')
      .attr('data-pull-request-root', model.root)
      .attr('data-pull-request-number', model.number > 0 ? String(model.number) : '')
      .attr('aria-busy', String(model.loading))
      .class(classes(panelClasses.pageLane, phoneTargets))
      .children(
        PanelParts.header(h, {
          leading: [
            Button(h, { props: { type: 'button' }, onPress: RepositoryPullRequestMessage.ClickedBack() })
              .attr('data-pull-request-back', '')
              .attr('aria-label', 'Back')
              .class(buttonClasses.iconHeader)
              .children(h.span.class(iconMasks.arrowLeft).attr('aria-hidden', 'true')),
          ],
          leadingPhoneOnly: true,
          title: row === null ? (valid ? `Pull request #${model.number}` : 'Pull request') : row.title,
          actions: valid
            ? [
                row !== null &&
                  canOpenViewer &&
                  Button(h, { props: { type: 'button' }, onPress: RepositoryPullRequestMessage.ClickedOpenInViewer() })
                    .attr('data-pull-request-open-viewer', '')
                    .class(buttonClasses.secondarySm)
                    .children('Open in viewer'),
                row !== null &&
                  h.a
                    .attr('data-pull-request-link', '')
                    .attr('href', row.url)
                    .attr('target', '_blank')
                    .attr('rel', 'noopener noreferrer')
                    .class(classes(buttonClasses.secondarySm, styles.action))
                    .children(PullRequestUi.forgeLinkLabel(row.url)),
                Button(h, { props: { type: 'button', disabled: model.loading }, onPress: RepositoryPullRequestMessage.ClickedRefresh() })
                  .attr('data-pr-refresh', '')
                  .attr('aria-label', 'Refresh')
                  .attr('data-tip', 'Refresh')
                  .class(buttonClasses.iconHeader)
                  .children(h.span.class(iconMasks.refresh).attr('aria-hidden', 'true')),
              ]
            : [],
        }),
        (model.loading || !model.opened) && row === null
          ? h.p.attr('role', 'status').attr('data-pull-request-loading', '').class(panelClasses.note).children('Reading the pull request…')
          : [],
        model.opened && !valid
          ? h.p
              .attr('data-pull-request-no-params', '')
              .class(panelClasses.note)
              .children(
                'Open a pull request from a repository’s pull request list: this panel shows one pull request, named by its repository root and number.',
              )
          : [],
        problem === null
          ? []
          : problem.hint === ''
            ? h.p.attr('role', 'alert').attr('data-pull-request-error', '').class(inlineError).children(problem.message)
            : h.div.class(styles.notice).children(Refusal.view(h, problem)),
        valid && row !== null
          ? h.div
              .attr('data-pull-request-detail', '')
              .class(styles.detail)
              .children(
                factsView(h, row, model.loadedAt === null ? null : TextKit.age({ now: model.now, at: model.loadedAt, style: 'detail' })),
                h.div
                  .attr('data-pull-request-detail-body', '')
                  .class(classes(prose, styles.body))
                  .children(
                    ...(parts.length === 0 ? [h.p.class(styles.empty).children('No description')] : bodyParts(h, parts, bodyRefs(h, row, model.pictures))),
                  ),
                checksView(h, row, model.checks, model.now, follows(model)),
                row.state !== 'open' || model.merge === null ? [] : mergeView(h, model, row, model.merge),
                filesView(h, model, row, canOpenViewer),
                h.div.class(styles.slot).children(
                  ...slotItems(h, {
                    slot: 'pull-request.sections',
                    params: { root: model.root, number: String(row.number) },
                    key: `pull-request-sections:${model.root}:${row.number}`,
                    onEmit: event => RepositoryPullRequestMessage.SlotAsked({ event }),
                  }),
                ),
              )
          : [],
      )
  },
})

export const RepositoryPullRequestEvents = IslandEvents

export const RepositoryPullRequest = RepositoryPullRequestNoDeps.pipe(
  Component.provide([ReadPullRequestOpening.layer, LoadPullRequestDetail.layer, LoadPullRequestPicture.layer, MergePullRequest.layer], { local: true }),
)

export default {
  component: RepositoryPullRequest,
  events: RepositoryPullRequestEvents,
  urlParams,
} satisfies IslandModule
