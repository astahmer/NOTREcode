import { Command, Component, UiSchema } from '@effect/ui'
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
import { slotItems } from '@notrecode/web-plugin/slot-items'
import { statusDot } from '@notrecode/web-plugin/status-dot'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Clock, Effect, Option, Schema } from 'effect'
import {
  type PullRequestCheck,
  type PullRequestCheckState,
  type PullRequestFile,
  type PullRequestRow,
  PullRequestCheck as PullRequestCheckSchema,
  PullRequestFile as PullRequestFileSchema,
  PullRequestRow as PullRequestRowSchema,
  vcsPullRequestGet,
  vcsPullRequestImage,
} from '../repository-pull-request-contracts.ts'
import { type BodyPart, pullRequestBody } from './pull-request-body.ts'
import { PullRequestUi } from './pull-request-shared.ts'

/**
 * One pull request of a repository (`repository-pull-request`, panel kind, params `root` and `number`): its title over
 * one line of facts (state, number, author, branches) and one of standing (checks, review, age), its description with its
 * pictures in place, its checks with their durations, its changed files with added and deleted lines, and the sections
 * other plugins contribute to `pull-request.sections`. Its forge page and "Open in viewer", when the forge refs operation
 * is served, are in the header. `vcs.pullRequest.get` answers every field; each picture comes through
 * `vcs.pullRequest.image`, one read each, and one that does not load stays a link to it; a read that refuses shows
 * the operation's message and next step with a copy button, and the last known pull request stays with its age while a
 * read runs or fails. Two panels keep their own pull request.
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
    now: Schema.Number,
  },
  Refused: { root: Schema.String, number: Schema.Int, message: Schema.String, hint: Schema.String, now: Schema.Number },
  Failed: { root: Schema.String, number: Schema.Int, message: Schema.String, now: Schema.Number },
  /** One picture of the description, ready to draw; `src` is null when it could not be read. */
  PictureRead: { root: Schema.String, number: Schema.Int, uri: Schema.String, src: Schema.NullOr(Schema.String) },
  ClickedRefresh: {},
  ClickedOpenInViewer: {},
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
  mono: css.class({ fontFamily: 'mono', fontSize: 'xs' }),
  counts: css.class({ flex: 'none', fontFamily: 'mono', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  added: css.class({ color: 'success-ink' }),
  removed: css.class({ color: 'danger-ink' }),
  checkName: css.class({ color: 'fg', fontSize: 'sm', overflowWrap: 'anywhere' }),
  checkLink: css.class({ color: 'fg', fontSize: 'sm', textDecorationLine: 'underline', textUnderlineOffset: '2px', overflowWrap: 'anywhere' }),
  checkState: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  checkDuration: css.class({ color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  notice: css.class({ margin: 0, paddingBlock: 1 }),
  status: css.class({ display: 'inline-grid', placeItems: 'center', width: '16px', height: '16px', flex: 'none' }),
  letter: css.class({ width: '16px', flex: 'none', textAlign: 'center' }),
  slot: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
}

const checkTone = (state: PullRequestCheckState) => {
  if (state === 'passing') return statusDot.success
  if (state === 'failing') return statusDot.danger
  if (state === 'pending') return statusDot.warning
  return statusDot.unknown
}

const checkWord = (state: PullRequestCheckState): string => ({ passing: 'passing', failing: 'failing', pending: 'running', unknown: 'unknown' })[state]

const checkDuration = (check: PullRequestCheck): string =>
  check.startedAt !== null && check.completedAt !== null ? TextKit.duration({ millis: check.completedAt - check.startedAt }) : 'duration unknown'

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

const totalsOf = (row: PullRequestRow, files: ReadonlyArray<PullRequestFile>): { readonly additions: number; readonly deletions: number } | null => {
  const known = files.map(linesOf)
  if (known.every(lines => lines !== null))
    return {
      additions: known.reduce((sum, lines) => sum + (lines?.additions ?? 0), 0),
      deletions: known.reduce((sum, lines) => sum + (lines?.deletions ?? 0), 0),
    }
  return row.additions !== null && row.deletions !== null ? { additions: row.additions, deletions: row.deletions } : null
}

const countCell = <M>(h: Html.H<M>, marker: string | undefined, lines: { readonly additions: number; readonly deletions: number } | null) => {
  const cell =
    lines === null
      ? h.span.class(classes(styles.counts, styles.unknown)).children('lines unknown')
      : h.span
          .class(styles.counts)
          .children(h.span.class(styles.added).children(`+${lines.additions}`), ' ', h.span.class(styles.removed).children(`−${lines.deletions}`))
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

const checkOrder = { failing: 0, pending: 1, unknown: 2, passing: 3 } satisfies Record<PullRequestCheckState, number>
/** Past this many, passing checks fold into one line: what needs a look is never below a page of green. */
const maxPassingShown = 5

const checkRow = (h: View, check: PullRequestCheck, index: number) => {
  const name = check.name === '' ? '(unnamed check)' : check.name
  return h.li
    .key(`${check.name}:${index}`)
    .attr('data-pull-request-check', check.name)
    .class(styles.item)
    .children(
      h.span
        .attr('aria-hidden', 'true')
        .class(styles.status)
        .children(h.span.class(checkTone(check.state))),
      h.span
        .class(styles.itemGrow)
        .children(
          check.url === null
            ? h.span.class(styles.checkName).children(name)
            : h.a.attr('href', check.url).attr('target', '_blank').attr('rel', 'noopener noreferrer').class(styles.checkLink).children(name),
          ' ',
          h.span.class(styles.checkState).children(checkWord(check.state)),
        ),
      h.span.class(styles.checkDuration).children(checkDuration(check)),
    )
}

const checksView = (h: View, checks: ReadonlyArray<PullRequestCheck>) => {
  const sorted = checks.toSorted((left, right) => checkOrder[left.state] - checkOrder[right.state])
  const passing = sorted.filter(check => check.state === 'passing')
  const folded = passing.length > maxPassingShown
  const shown = folded ? sorted.filter(check => check.state !== 'passing') : sorted
  return h.div.class(styles.section).children(
    h.h2.class(styles.sectionTitle).children('Checks'),
    shown.length === 0 ? [] : h.ul.class(styles.list).children(...shown.map((check, index) => checkRow(h, check, index))),
    folded
      ? h.details
          .attr('data-pull-request-passing', '')
          .class(styles.fold)
          .children(
            h.summary.class(styles.foldSummary).children(`${passing.length} passing checks`),
            h.ul.class(styles.list).children(...passing.map((check, index) => checkRow(h, check, index))),
          )
      : [],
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
  loadedAt: Schema.NullOr(Schema.Int),
  now: Schema.Number,
  problem: Schema.NullOr(PullRequestUi.Problem),
})

type RepositoryPullRequestModel = typeof RepositoryPullRequestModel.Type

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
        loadedAt: null,
        problem: null,
      })
      return valid ? next.run(LoadPullRequestDetail.make({ root: root.trim(), number: parsed })) : next.evolve({ loading: false })
    },
    Loaded: ($, { root, number, row, body, files, filesCapped, checks, now }) => {
      if (root !== $.model.root || number !== $.model.number) return $.evolve({})
      const { pictures, wanted } = picturesFor(body, $.model.pictures)
      return $.evolve({
        loading: false,
        row,
        body,
        pictures,
        files: [...files],
        filesCapped,
        checks: [...checks],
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
      return $.evolve({ loading: true, problem: null }).run(LoadPullRequestDetail.make({ root: $.model.root, number: $.model.number }))
    },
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
    ClickedBack: $ => $.emit(IslandEvents.RunCommand({ command: 'history.back', input: {} })),
    SlotAsked: ($, { event }) => $.emit(event),
  },
  view: (h, model) => {
    const row = model.row
    const valid = model.root !== '' && model.number > 0
    const canOpenViewer = pageOperations.serves(['vcs.pullRequest.refs'])
    const totals = row === null ? null : totalsOf(row, model.files)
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
                model.checks.length === 0 ? [] : checksView(h, model.checks),
                h.div.class(styles.section).children(
                  h.div
                    .class(styles.sectionHead)
                    .children(
                      h.h2
                        .class(styles.sectionTitle)
                        .children(
                          model.files.length === 0
                            ? model.filesCapped
                              ? 'Changed files'
                              : 'No files changed'
                            : `${model.files.length} file${model.files.length === 1 ? '' : 's'}`,
                        ),
                      countCell(h, 'data-pull-request-detail-lines', totals),
                    ),
                  model.filesCapped
                    ? h.p.attr('data-pull-request-files-capped', '').class(styles.sectionNote).children('The first 100 files; more exist.')
                    : [],
                  model.files.length === 0
                    ? []
                    : h.ul.class(styles.list).children(
                        ...model.files.map((file, index) => {
                          const lines = linesOf(file)
                          return h.li
                            .key(`${file.path}:${index}`)
                            .attr('data-pull-request-file', file.path)
                            .class(styles.item)
                            .children(
                              h.span
                                .attr('aria-hidden', 'true')
                                .class(classes(styles.mono, styles.unknown, styles.letter))
                                .children(statusLetter(file.status)),
                              h.span.class(classes(styles.itemGrow, styles.mono)).children(file.path),
                              countCell(h, undefined, lines),
                            )
                        }),
                      ),
                ),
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
  Component.provide([ReadPullRequestOpening.layer, LoadPullRequestDetail.layer, LoadPullRequestPicture.layer], { local: true }),
)

export default {
  component: RepositoryPullRequest,
  events: RepositoryPullRequestEvents,
  urlParams,
} satisfies IslandModule
