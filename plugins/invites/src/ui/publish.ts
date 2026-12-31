import { pageCode } from '@notrecode/web-plugin/page-part'
import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import {
  type ShareLink,
  ShareLink as ShareLinkSchema,
  SharePreview,
  type SharePreviewEntry,
  type ShareRedactionSpan,
  ShareScope,
  ShareLinksFailure,
  shareLinksCreate,
  shareLinksDownload,
  shareLinksList,
  shareLinksPreview,
  shareLinksReset,
  shareLinksRevoke,
  shareLinksSummarize,
} from '@notrecode/share-links/contracts'
import { webPublicOrigin } from '@notrecode/web-auth/contracts'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { classes } from '@notrecode/web-plugin/design'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PageAddress } from '@notrecode/web-plugin/page-address'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { QrCode, qrView as kitQr } from '@notrecode/web-plugin/qr'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { Clock, Effect, Layer, Schema } from 'effect'

/**
 * Share's Publish tab (multiplayer M23): a public, read-only page of this thread — the whole thread, a range of messages,
 * or a summary the person generated and edited — previewed exactly as the server would serve it (redacted, with what
 * redaction replaced highlighted and counted), each message hideable, with an expiry (7 days unless picked), published as
 * a snapshot on the public origin and copied, or downloaded as the same static page. Below, this thread's public pages
 * with their views, expiry and Revoke. Every byte that leaves goes through `shareLinks.*` on the server: this view only
 * chooses. When public pages are off, or `publicPages` keeps them from this person, it says so and who can change it.
 */

const Mode = Schema.Literals(['whole', 'range', 'summary'])
type Mode = typeof Mode.Type

/** The expiries offered: days, or none (only when `policy.never`). */
const Expiry = Schema.Literals(['1', '7', '30', 'never'])
type Expiry = typeof Expiry.Type

const modeOptions: ReadonlyArray<{ readonly value: Mode; readonly label: string }> = [
  { value: 'whole', label: 'Whole' },
  { value: 'range', label: 'Range' },
  { value: 'summary', label: 'Summary' },
]

const expiryLabels = { '1': '1 day', '7': '7 days', '30': '30 days', never: 'Never' } satisfies Record<Expiry, string>

/** The selection every Publish call sends: what is published and which messages are left off. */
const Selection = Schema.Struct({ thread: Schema.String, scope: ShareScope, hidden: Schema.Array(Schema.Int) })
type Selection = typeof Selection.Type

export const PublishMessage = UiSchema.TaggedEnum({
  Loaded: {
    preview: SharePreview,
    links: Schema.Array(ShareLinkSchema),
    now: Schema.Number,
    mode: Mode,
    fromSeq: Schema.NullOr(Schema.Int),
    toSeq: Schema.NullOr(Schema.Int),
  },
  /** Public pages cannot be made here at all: share-links is off or not exposed to this browser. */
  Unavailable: { why: Schema.String },
  Previewed: { preview: SharePreview },
  PickedMode: { value: Schema.String },
  PickedFrom: { value: Schema.String },
  PickedTo: { value: Schema.String },
  ToggledHide: { seq: Schema.Int },
  PickedExpiry: { value: Schema.String },
  ClickedGenerate: {},
  Generated: { text: Schema.String },
  TypedSummary: { value: Schema.String },
  /** The summary field lost focus: the preview reads the edited text through the server's redaction. */
  CommittedSummary: {},
  ClickedPublish: {},
  /** The link made, whether the clipboard took it, and this thread's pages read again with it. */
  Published: { url: Schema.String, copied: Schema.Boolean, links: Schema.Array(ShareLinkSchema), now: Schema.Number },
  ClickedCopy: {},
  Copied: { copied: Schema.Boolean },
  ToggledQr: {},
  QrReady: { qr: QrCode },
  ClickedDownload: {},
  Downloaded: {},
  ClickedRevoke: { id: Schema.String },
  Revoked: {},
  ClickedReset: { id: Schema.String },
  /** The person said yes to Reset: the new link is being made. */
  ResetConfirmed: {},
  /** Reset's new link, whether the clipboard took it, and the list read again; the old link already answers 404. */
  Reissued: { url: Schema.String, copied: Schema.Boolean, links: Schema.Array(ShareLinkSchema), now: Schema.Number },
  Listed: { links: Schema.Array(ShareLinkSchema), now: Schema.Number },
  Cancelled: {},
  Failed: { message: Schema.String },
  /** Retry, after a first read that failed. */
  Retried: {},
})
export type PublishMessage = typeof PublishMessage.Type

/** Whether the server lets this person publish, in words, with who can change it; `null` when they may. */
const refusalOf = (preview: SharePreview): string | null => {
  if (preview.policy.publish === 'off')
    return 'Public pages are turned off on this server (share-links publicPages: off). The installation owner can turn them on in Settings.'
  if (preview.policy.publish === 'admins-only')
    return 'Only the installation owner may publish public pages here (share-links publicPages: admins). Ask them to publish it, or to allow everyone in Settings.'
  return null
}

const unavailable = 'Public pages are not available on this server: the share-links plugin is off. The installation owner can turn it on in Settings → Plugins.'

const expiryOf = (days: number): Expiry => {
  if (days === 0) return 'never'
  if (days === 1) return '1'
  if (days === 30) return '30'
  return '7'
}

/** The page's public origin, remembered so the link copied names the address another person opens (`PageAddress`). */
const rememberOrigin = (client: KernelClient['Service']) =>
  client.invokeById(webPublicOrigin.id, {}).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(webPublicOrigin.output)),
    Effect.map(answer => PageAddress.remember(answer.origin)),
    Effect.ignore,
  )

/**
 * The thread's preview, its public pages and the public origin, read when the tab opens. `from` is the message "Share
 * from here" was picked on: the range starts there and runs to the newest message.
 */
export class LoadPublish extends Command.Service<LoadPublish>()('invites/LoadPublish', {
  args: { thread: Schema.String, from: Schema.NullOr(Schema.String) },
  success: PublishMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread, from }: { readonly thread: string; readonly from: string | null }) =>
        Effect.gen(function* () {
          yield* rememberOrigin(client)
          const whole = yield* client.invoke(shareLinksPreview, { thread })
          const first = whole.outline[0]?.seq ?? null
          const last = whole.outline.at(-1)?.seq ?? null
          const picked = from === null ? undefined : whole.outline.find(entry => entry.id === from)
          const links = yield* client.invoke(shareLinksList, { thread }).pipe(Effect.orElseSucceed((): ReadonlyArray<ShareLink> => []))
          const now = yield* Clock.currentTimeMillis
          if (picked === undefined || last === null) return PublishMessage.Loaded({ preview: whole, links, now, mode: 'whole', fromSeq: first, toSeq: last })
          const ranged = yield* client.invoke(shareLinksPreview, { thread, scope: { kind: 'range', fromSeq: picked.seq, toSeq: last } })

          return PublishMessage.Loaded({ preview: ranged, links, now, mode: 'range', fromSeq: picked.seq, toSeq: last })
        }).pipe(
          // The server's own refusal says why (the thread is not readable, storage failed); anything else means no
          // share-links here to ask: off, or not exposed to this browser.
          Effect.catch(error =>
            Effect.succeed(PublishMessage.Unavailable({ why: error instanceof ShareLinksFailure ? `${error.message}. ${error.hint}` : unavailable })),
          ),
        )
    }),
  )
}

/** What the page would serve for the current choice, redacted by the server; a later choice cancels an earlier read. */
export class PreviewPublish extends Command.Service<PreviewPublish>()('invites/PreviewPublish', {
  args: Selection.fields,
  success: PublishMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (selection: Selection) =>
        client.invoke(shareLinksPreview, selection).pipe(
          Effect.match({
            onSuccess: preview => PublishMessage.Previewed({ preview }),
            onFailure: error => PublishMessage.Failed({ message: `${describeError(error)}. Retry.` }),
          }),
        )
    }),
  )
}

/** Generate: one model call drafts a summary of the chosen messages (spends money, so only on the press). */
export class GenerateSummary extends Command.Service<GenerateSummary>()('invites/GenerateSummary', {
  args: Selection.fields,
  success: PublishMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (selection: Selection) =>
        client.invoke(shareLinksSummarize, selection).pipe(
          Effect.match({
            onSuccess: answer => PublishMessage.Generated({ text: answer.text }),
            onFailure: error => PublishMessage.Failed({ message: `${describeError(error)}. Retry.` }),
          }),
        )
    }),
  )
}

/** Publish & copy: a snapshot link on the public origin, copied at once; the page shows it either way. */
export class PublishPage extends Command.Service<PublishPage>()('invites/PublishPage', {
  args: { ...Selection.fields, expiry: Expiry },
  success: PublishMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ expiry, ...selection }: Selection & { readonly expiry: Expiry }) =>
        client
          .invoke(shareLinksCreate, {
            ...selection,
            mode: 'snapshot',
            ...(expiry === 'never' ? { neverExpires: true } : { expiresInHours: Number(expiry) * 24 }),
          })
          .pipe(
            Effect.flatMap(created =>
              Effect.gen(function* () {
                const url = PageAddress.of(created.path)
                const copied = yield* copyText(url)
                // The list read again: views and expiry as the server keeps them. Unread, the new page shows on its own.
                const links = yield* client.invoke(shareLinksList, { thread: selection.thread }).pipe(Effect.orElseSucceed(() => [created.share]))
                const now = yield* Clock.currentTimeMillis

                return PublishMessage.Published({ url, copied, links, now })
              }),
            ),
            Effect.catch(error => Effect.succeed(PublishMessage.Failed({ message: `${describeError(error)}. Retry.` }))),
          )
    }),
  )
}

/** The published link onto the clipboard again. */
export class CopyPublished extends Command.Service<CopyPublished>()('invites/CopyPublished', { args: { url: Schema.String }, success: PublishMessage }) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ url }: { readonly url: string }) => Effect.map(copyText(url), copied => PublishMessage.Copied({ copied }))),
  )
}

/** The published link as the page's one QR code, its encoder loaded with the first one. */
export class MakePublishQr extends Command.Service<MakePublishQr>()('invites/MakePublishQr', { args: { url: Schema.String }, success: PublishMessage }) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ url }: { readonly url: string }) =>
      pageCode(() => import('@notrecode/web-plugin/qr-encode')).pipe(Effect.map(qr => PublishMessage.QrReady({ qr: qr.encodeQr(url) }))),
    ),
  )
}

/** Saves the HTML file the browser is handed: an object URL clicked through a detached anchor, then released. */
const saveFile = (filename: string, html: string) =>
  Effect.sync(() => {
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    anchor.rel = 'noopener'
    anchor.click()
    URL.revokeObjectURL(url)
  })

/** Download: the same static page the server would publish, saved as a file (which nothing can revoke). */
export class DownloadPage extends Command.Service<DownloadPage>()('invites/DownloadPage', { args: Selection.fields, success: PublishMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (selection: Selection) =>
        client.invoke(shareLinksDownload, selection).pipe(
          Effect.flatMap(file => saveFile(file.filename, file.html)),
          Effect.match({
            onSuccess: () => PublishMessage.Downloaded(),
            onFailure: error => PublishMessage.Failed({ message: `${describeError(error)}. Retry.` }),
          }),
        )
    }),
  )
}

/** Revoke asks first in the page dialog, then turns the page off for every viewer and reads the list again. */
export class RevokePage extends Command.Service<RevokePage>()('invites/RevokePage', {
  args: { thread: Schema.String, id: Schema.String },
  success: PublishMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const dialogs = yield* PageDialog

      const revoke = (thread: string, id: string) =>
        client.invoke(shareLinksRevoke, { id, confirm: true }).pipe(
          Effect.andThen(client.invoke(shareLinksList, { thread })),
          Effect.flatMap(links => Effect.map(Clock.currentTimeMillis, now => PublishMessage.Listed({ links, now }))),
          Effect.catch(error => Effect.succeed(PublishMessage.Failed({ message: `${describeError(error)}. Retry.` }))),
        )
      return ({ thread, id }: { readonly thread: string; readonly id: string }) =>
        askPerson<PublishMessage>(dialogs, {
          plugin: 'invites',
          title: 'Revoke this public page?',
          body: 'The link stops working for everyone at once and its snapshot is deleted. Copies people saved are not affected.',
          confirmLabel: 'Revoke',
          tone: 'danger',
          yes: PublishMessage.Revoked(),
          no: PublishMessage.Cancelled(),
          busy: message => PublishMessage.Failed({ message }),
        }).pipe(Effect.flatMap(answer => (answer._tag === 'Revoked' ? revoke(thread, id) : Effect.succeed(answer))))
    }),
  )
}

/**
 * Reset asks first, then gives the page a new link with the tab's expiry pick and kills the old one: for a link that went
 * further than meant, without losing the page's views or making a second page.
 */
export class ResetPage extends Command.Service<ResetPage>()('invites/ResetPage', {
  args: { thread: Schema.String, id: Schema.String, expiry: Expiry },
  success: PublishMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const dialogs = yield* PageDialog

      const reset = (thread: string, id: string, expiry: Expiry) =>
        client
          .invoke(shareLinksReset, {
            id,
            confirm: true,
            ...(expiry === 'never' ? { neverExpires: true } : { expiresInHours: Number(expiry) * 24 }),
          })
          .pipe(
            Effect.flatMap(made =>
              Effect.gen(function* () {
                const url = PageAddress.of(made.path)
                const copied = yield* copyText(url)
                const links = yield* client.invoke(shareLinksList, { thread }).pipe(Effect.orElseSucceed(() => [made.share]))
                const now = yield* Clock.currentTimeMillis

                return PublishMessage.Reissued({ url, copied, links, now })
              }),
            ),
            Effect.catch(error => Effect.succeed(PublishMessage.Failed({ message: `${describeError(error)}. Retry.` }))),
          )
      return ({ thread, id, expiry }: { readonly thread: string; readonly id: string; readonly expiry: Expiry }) =>
        askPerson<PublishMessage>(dialogs, {
          plugin: 'invites',
          title: 'Reset this public page’s link?',
          body: `The current link stops working for everyone at once; the page gets a new link that ${expiry === 'never' ? 'never expires' : `expires after ${expiryLabels[expiry]}`}. Its open pages stay.`,
          confirmLabel: 'Reset link',
          tone: 'danger',
          yes: PublishMessage.ResetConfirmed(),
          no: PublishMessage.Cancelled(),
          busy: message => PublishMessage.Failed({ message }),
        }).pipe(Effect.flatMap(answer => (answer._tag === 'ResetConfirmed' ? reset(thread, id, expiry) : Effect.succeed(answer))))
    }),
  )
}

/** How long until a moment, in a row's words: "18 h", "3 d". */
const until = (now: number, at: number): string => {
  const hours = Math.max(0, Math.round((at - now) / 3_600_000))
  if (hours < 1) return 'under an hour'
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`
}

const scopeLabel = (link: ShareLink): string => {
  if (link.scope.kind === 'range') return `Messages ${link.scope.fromSeq}–${link.scope.toSeq}`
  if (link.scope.kind === 'summary') return 'Summary'
  return link.mode === 'live' ? 'Whole thread, live' : 'Whole thread'
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

const styles = {
  body: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5 }),
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  label: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  row: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, minWidth: 0 }),
  // From and To, one under the other at the sheet's width: a message's first words fit, and neither spills past the sheet.
  range: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: 0.5, minWidth: 0, '& > *': { minWidth: 0 } }),
  // The preview: a short scrolling list of what the page would serve, each message with its Hide.
  preview: css.class({
    margin: 0,
    padding: 0,
    listStyle: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    maxHeight: '240px',
    overflowY: 'auto',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    paddingBlock: 0.5,
    paddingInline: 1,
    phone: { maxHeight: '40vh' },
  }),
  entry: css.class({ display: 'flex', alignItems: 'flex-start', gap: 1, minWidth: 0, paddingBlock: 0.25 }),
  entryText: css.class({ flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 0.25, fontSize: 'sm' }),
  author: css.class({ color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  line: css.class({ margin: 0, overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }),
  hiddenLine: css.class({ margin: 0, color: 'fg-muted', fontStyle: 'italic', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  // What redaction replaced: a quiet tint, so the person sees where the page differs from the thread.
  mark: css.class({ backgroundColor: 'bg-hover', color: 'fg', borderRadius: 'sm', paddingInline: 0.25 }),
  counts: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  summary: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '120px',
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    resize: 'vertical',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  }),
  link: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    boxSizing: 'border-box',
    height: '32px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg-muted',
    fontFamily: 'mono',
    fontSize: 'xs',
    phone: { height: 'tap' },
  }),
  actions: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 0.5,
    phone: { '& > button': { flex: '1 1 auto', justifyContent: 'center' } },
  }),
  warning: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  // A finger's target on a phone or a touch screen: the small buttons grow to 44 px there, as Share's own.
  target: css.class({ phone: { minHeight: 'tap', minWidth: 'tap' }, touch: { minHeight: 'tap', minWidth: 'tap' } }),
  pages: css.class({ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column' }),
  page: css.class({ display: 'flex', alignItems: 'center', gap: 1, minHeight: '44px', paddingBlock: 0.25 }),
  pageFacts: css.class({ flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 0.25 }),
  pageName: css.class({ fontSize: 'sm', fontWeight: 'medium', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  error: css.class({ margin: 0, color: 'danger-ink', fontSize: 'sm' }),
}

const Model = Schema.Struct({
  status: Schema.Literals(['loading', 'ready', 'unavailable']),
  why: Schema.String,
  mode: Mode,
  fromSeq: Schema.NullOr(Schema.Int),
  toSeq: Schema.NullOr(Schema.Int),
  hidden: Schema.Array(Schema.Int),
  preview: Schema.NullOr(SharePreview),
  summary: Schema.String,
  generating: Schema.Boolean,
  busy: Schema.Boolean,
  expiry: Expiry,
  links: Schema.Array(ShareLinkSchema),
  now: Schema.Number,
  published: Schema.NullOr(Schema.String),
  copied: Schema.Boolean,
  qr: Schema.NullOr(QrCode),
  qrOpen: Schema.Boolean,
  error: Schema.String,
  notice: Schema.String,
})
type Model = typeof Model.Type

/** The tab's thread, and the message "Share from here" was picked on (`null`: the whole thread). */
const Props = Schema.Struct({ threadId: Schema.String, from: Schema.NullOr(Schema.String) })

/** What the current choice publishes; a summary with no text yet has nothing to publish. */
const scopeOf = (model: Model): ShareScope | null => {
  if (model.mode === 'summary') return model.summary.trim() === '' ? null : { kind: 'summary', text: model.summary }
  if (model.mode === 'range' && model.fromSeq !== null && model.toSeq !== null)
    return { kind: 'range', fromSeq: Math.min(model.fromSeq, model.toSeq), toSeq: Math.max(model.fromSeq, model.toSeq) }
  return { kind: 'whole' }
}

/** The messages a summary is drafted from: the range picked (the whole outline by default) minus the hidden ones. */
const basisOf = (model: Model): ShareScope =>
  model.fromSeq !== null && model.toSeq !== null
    ? { kind: 'range', fromSeq: Math.min(model.fromSeq, model.toSeq), toSeq: Math.max(model.fromSeq, model.toSeq) }
    : { kind: 'whole' }

const selectionOf = (thread: string, model: Model, scope: ShareScope): Selection => ({
  thread,
  scope,
  hidden: scope.kind === 'summary' ? [] : [...model.hidden],
})

/** A served line with what redaction replaced marked: `[REDACTED:…]` and `~` shown as the page shows them, tinted. */
const markedLine = (h: Html.H<PublishMessage>, line: string, spans: ReadonlyArray<ShareRedactionSpan>) => {
  const redacted = (span: ShareRedactionSpan) =>
    h.mark
      .class(styles.mark)
      .attr('data-redacted', span.kind)
      .attr('data-tip', span.kind === 'secret' ? 'A credential, replaced' : 'A home folder, shortened')
      .children(line.slice(span.start, span.end))
  // The type names the local function, not `h.mark`: the dev source tagger rewrites every `h.<tag>` it sees, types too.
  const parts: Array<string | ReturnType<typeof redacted>> = []
  let at = 0
  for (const span of [...spans].sort((left, right) => left.start - right.start)) {
    if (span.start < at) continue
    if (span.start > at) parts.push(line.slice(at, span.start))
    parts.push(redacted(span))
    at = span.end
  }
  if (at < line.length) parts.push(line.slice(at))
  return h.p.class(styles.line).children(...parts)
}

const entryLines = (h: Html.H<PublishMessage>, preview: SharePreview, index: number, entry: typeof SharePreviewEntry.Type) =>
  entry.lines.map((line, lineIndex) =>
    markedLine(
      h,
      line,
      preview.spans.filter(span => span.entry === index && span.line === lineIndex),
    ),
  )

const previewList = (h: Html.H<PublishMessage>, model: Model, preview: SharePreview) => {
  if (model.mode === 'summary')
    return preview.entries.length === 0 || scopeOf(model) === null
      ? null
      : h.ul
          .class(styles.preview)
          .attr('data-publish', 'preview')
          .children(
            ...preview.entries.map((entry, index) =>
              h.li
                .key(`summary-${index}`)
                .class(styles.entry)
                .children(h.div.class(styles.entryText).children(...entryLines(h, preview, index, entry))),
            ),
          )
  const scope = scopeOf(model)
  const inRange = (seq: number) => scope === null || scope.kind !== 'range' || (seq >= scope.fromSeq && seq <= scope.toSeq)
  const hidden = new Set(model.hidden)
  return h.ul
    .class(styles.preview)
    .attr('data-publish', 'preview')
    .children(
      ...preview.outline
        .filter(entry => inRange(entry.seq))
        .map(entry => {
          const index = preview.entries.findIndex(served => served.seq === entry.seq)
          const served = preview.entries[index]
          const isHidden = hidden.has(entry.seq)
          return h.li
            .key(String(entry.seq))
            .class(styles.entry)
            .attr('data-publish-entry', String(entry.seq))
            .attr('data-hidden', isHidden ? 'true' : 'false')
            .children(
              h.div
                .class(styles.entryText)
                .children(
                  h.span.class(styles.author).children(`${entry.author} · #${entry.seq}`),
                  ...(isHidden || served === undefined
                    ? [h.p.class(styles.hiddenLine).children(isHidden ? 'Hidden from the page' : entry.excerpt)]
                    : entryLines(h, preview, index, served)),
                ),
              h.button
                .attr('type', 'button')
                .class(classes(buttonClasses.ghostSm, styles.target))
                .attr('data-publish', 'hide')
                .attr('aria-pressed', isHidden ? 'true' : 'false')
                .attr('aria-label', isHidden ? `Show message ${entry.seq} on the page` : `Hide message ${entry.seq} from the page`)
                .on('click', PublishMessage.ToggledHide({ seq: entry.seq }))
                .children(isHidden ? 'Show' : 'Hide'),
            )
        }),
    )
}

const countsLine = (h: Html.H<PublishMessage>, preview: SharePreview) =>
  h.p
    .class(styles.counts)
    .attr('data-publish', 'counts')
    .children(`${plural(preview.secrets, 'secret')}, ${plural(preview.paths, 'path')} hidden`)

const outlineOptions = (preview: SharePreview) =>
  preview.outline.map(entry => ({ value: String(entry.seq), label: `#${entry.seq} ${entry.author}: ${entry.excerpt.slice(0, 48)}` }))

/** This thread's pages; Reset only where this person may publish, as the server would refuse it otherwise. */
const pagesList = (h: Html.H<PublishMessage>, model: Model, canReset: boolean) =>
  model.links.length === 0
    ? null
    : h.section.class(styles.section).children(
        h.h3.class(styles.label).children('Public pages of this thread'),
        h.ul
          .class(styles.pages)
          .attr('data-publish', 'pages')
          .children(
            ...model.links.map(link =>
              h.li
                .key(link.id)
                .class(styles.page)
                .attr('data-publish-page', link.id)
                .children(
                  h.span
                    .class(styles.pageFacts)
                    .children(
                      h.span.class(styles.pageName).children(scopeLabel(link)),
                      h.span
                        .class(styles.facts)
                        .children(
                          `${plural(link.views, 'view')} · ${link.expiresAt === null ? 'never expires' : `ends in ${until(model.now, link.expiresAt)}`}${link.protected ? ' · passphrase' : ''}`,
                        ),
                    ),
                  // Reset is the neutral bordered button and Revoke the danger one (M64): two ghosts side by side read
                  // alike, though one keeps the page and the other ends it. Each names its page for a screen reader.
                  canReset &&
                    h.button
                      .attr('type', 'button')
                      .class(classes(buttonClasses.secondarySm, styles.target))
                      .attr('data-publish', 'reset')
                      .attr('aria-label', `Reset the link of the ${scopeLabel(link).toLowerCase()} page`)
                      .attr('data-tip', 'A new link with the expiry picked above; the current one stops working')
                      .disabled(model.busy)
                      .on('click', PublishMessage.ClickedReset({ id: link.id }))
                      .children('Reset link'),
                  h.button
                    .attr('type', 'button')
                    .class(classes(buttonClasses.danger, styles.target))
                    .attr('data-publish', 'revoke')
                    .attr('aria-label', `Revoke the ${scopeLabel(link).toLowerCase()} page`)
                    .attr('data-tip', 'The page stops opening for everyone, for good')
                    .disabled(model.busy)
                    .on('click', PublishMessage.ClickedRevoke({ id: link.id }))
                    .children('Revoke'),
                ),
            ),
          ),
      )

const readyView = (h: Html.H<PublishMessage>, model: Model, preview: SharePreview) => {
  const refused = refusalOf(preview)
  if (refused !== null) return [h.p.class(styles.note).attr('data-publish', 'refused').attr('role', 'status').children(refused), pagesList(h, model, false)]
  const scope = scopeOf(model)
  const expiries: ReadonlyArray<Expiry> = preview.policy.never ? ['1', '7', '30', 'never'] : ['1', '7', '30']
  return [
    PanelParts.segmented(h, {
      label: 'What to publish',
      value: model.mode,
      options: modeOptions,
      onPick: value => PublishMessage.PickedMode({ value }),
      marker: 'data-publish-mode',
    }),
    model.mode === 'range' &&
      h.div
        .class(styles.range)
        .attr('data-publish', 'range')
        .children(
          SelectField(h, {
            key: 'publish-from',
            props: { id: 'publish-from', label: 'From message', value: String(model.fromSeq ?? ''), options: outlineOptions(preview), wide: true },
            onEmit: ({ value }) => PublishMessage.PickedFrom({ value }),
          }),
          SelectField(h, {
            key: 'publish-to',
            props: { id: 'publish-to', label: 'To message', value: String(model.toSeq ?? ''), options: outlineOptions(preview), wide: true },
            onEmit: ({ value }) => PublishMessage.PickedTo({ value }),
          }),
        ),
    model.mode === 'summary' &&
      h.section.class(styles.section).children(
        h.div.class(styles.row).children(
          h.button
            .attr('type', 'button')
            .class(classes(buttonClasses.secondarySm, styles.target))
            .attr('data-publish', 'generate')
            .disabled(model.generating)
            .on('click', PublishMessage.ClickedGenerate())
            .children(model.generating ? 'Generating…' : model.summary === '' ? 'Generate' : 'Generate again'),
          h.span.class(styles.facts).children('One model call over the redacted messages; edit the draft before you publish.'),
        ),
        h.textarea
          .class(styles.summary)
          .attr('data-publish', 'summary')
          .attr('aria-label', 'Summary to publish')
          .attr('placeholder', 'Generate a draft, or write the summary here')
          .attr('maxlength', '20000')
          .value(model.summary)
          .on('input', ({ value }) => PublishMessage.TypedSummary({ value }))
          .on('blur', PublishMessage.CommittedSummary()),
      ),
    h.section.class(styles.section).children(h.h3.class(styles.label).children('Preview'), previewList(h, model, preview), countsLine(h, preview)),
    h.div.class(styles.row).children(
      SelectField(h, {
        key: 'publish-expiry',
        props: {
          id: 'publish-expiry',
          label: 'Link expires after',
          value: model.expiry,
          options: expiries.map(value => ({ value, label: expiryLabels[value] })),
        },
        onEmit: ({ value }) => PublishMessage.PickedExpiry({ value }),
      }),
      h.span.class(styles.facts).children('Anyone with the link can read this page, without signing in.'),
    ),
    h.div.class(styles.actions).children(
      h.button
        .attr('type', 'button')
        .class(classes(buttonClasses.primarySm, styles.target))
        .attr('data-publish', 'publish')
        .disabled(model.busy || scope === null)
        .on('click', PublishMessage.ClickedPublish())
        .children(h.span.class(iconMasks.link).attr('aria-hidden', 'true'), 'Publish & copy'),
      h.button
        .attr('type', 'button')
        .class(classes(buttonClasses.secondarySm, styles.target))
        .attr('data-publish', 'download')
        .disabled(model.busy || scope === null)
        .on('click', PublishMessage.ClickedDownload())
        .children('Download'),
    ),
    h.p.class(styles.warning).attr('data-publish', 'download-warning').children('A downloaded file cannot be revoked: it is yours to send or keep.'),
    model.published !== null &&
      h.div
        .class(styles.row)
        .attr('data-publish', 'published')
        .children(
          h.input.class(styles.link).attr('type', 'text').attr('readonly', '').attr('aria-label', 'Public page link').value(model.published),
          h.button
            .attr('type', 'button')
            .class(classes(buttonClasses.secondarySm, styles.target))
            .attr('data-publish', 'copy')
            .on('click', PublishMessage.ClickedCopy())
            .children(model.copied ? 'Copied' : 'Copy'),
          h.button
            .attr('type', 'button')
            .class(classes(buttonClasses.iconSm, styles.target))
            .attr('data-publish', 'qr')
            .attr('aria-label', 'QR code of the page')
            .attr('aria-pressed', model.qrOpen ? 'true' : 'false')
            .on('click', PublishMessage.ToggledQr())
            .children(h.span.class(iconMasks.qr).attr('aria-hidden', 'true')),
        ),
    model.qrOpen && model.qr !== null && kitQr(h, { code: model.qr, label: 'QR code of the page' }).attr('data-publish', 'qr-code'),
    model.notice !== '' && h.p.class(styles.note).attr('data-publish', 'notice').attr('role', 'status').children(model.notice),
    pagesList(h, model, true),
  ]
}

const decodeMode = Schema.decodeUnknownOption(Mode)
const decodeExpiry = Schema.decodeUnknownOption(Expiry)
const seqOf = (value: string): number | null => (/^\d+$/u.test(value) ? Number(value) : null)

const Def = Html.component({ name: 'SharePublish', props: Props, model: Model, message: PublishMessage })

/** The Publish tab without services: what a scene test drives. */
export const publishComponent = Def.make({
  init: $ =>
    $.set({
      status: 'loading',
      why: '',
      mode: 'whole',
      fromSeq: null,
      toSeq: null,
      hidden: [],
      preview: null,
      summary: '',
      generating: false,
      busy: false,
      expiry: '7',
      links: [],
      now: 0,
      published: null,
      copied: false,
      qr: null,
      qrOpen: false,
      error: '',
      notice: '',
    }).run(LoadPublish.make({ thread: $.props.threadId, from: $.props.from })),
  update: {
    Loaded: ($, { preview, links, now, mode, fromSeq, toSeq }) =>
      $.evolve({ status: 'ready', preview, links: [...links], now, mode, fromSeq, toSeq, expiry: expiryOf(preview.policy.defaultExpiryDays) }),
    Unavailable: ($, { why }) => $.evolve({ status: 'unavailable', why }),
    Previewed: ($, { preview }) => $.evolve({ preview }),
    PickedMode: ($, { value }) => {
      const mode = decodeMode(value)
      if (mode._tag === 'None' || mode.value === $.model.mode) return $
      const next = $.evolve({ mode: mode.value, error: '', published: null, qrOpen: false })
      const scope = scopeOf(next.model)
      return scope === null ? next : next.run(PreviewPublish.make(selectionOf($.props.threadId, next.model, scope)))
    },
    PickedFrom: ($, { value }) => {
      const next = $.evolve({ fromSeq: seqOf(value) })
      const scope = scopeOf(next.model)
      return scope === null ? next : next.run(PreviewPublish.make(selectionOf($.props.threadId, next.model, scope)))
    },
    PickedTo: ($, { value }) => {
      const next = $.evolve({ toSeq: seqOf(value) })
      const scope = scopeOf(next.model)
      return scope === null ? next : next.run(PreviewPublish.make(selectionOf($.props.threadId, next.model, scope)))
    },
    ToggledHide: ($, { seq }) => {
      const hidden = $.model.hidden.includes(seq) ? $.model.hidden.filter(each => each !== seq) : [...$.model.hidden, seq].sort((left, right) => left - right)
      const next = $.evolve({ hidden })
      const scope = scopeOf(next.model)
      return scope === null ? next : next.run(PreviewPublish.make(selectionOf($.props.threadId, next.model, scope)))
    },
    PickedExpiry: ($, { value }) => {
      const expiry = decodeExpiry(value)
      return expiry._tag === 'Some' ? $.evolve({ expiry: expiry.value }) : $
    },
    ClickedGenerate: $ =>
      $.model.generating ? $ : $.evolve({ generating: true, error: '' }).run(GenerateSummary.make(selectionOf($.props.threadId, $.model, basisOf($.model)))),
    Generated: ($, { text }) => {
      const next = $.evolve({ generating: false, summary: text })
      const scope = scopeOf(next.model)
      return scope === null ? next : next.run(PreviewPublish.make(selectionOf($.props.threadId, next.model, scope)))
    },
    TypedSummary: ($, { value }) => $.evolve({ summary: value }),
    CommittedSummary: $ => {
      const scope = scopeOf($.model)
      return scope === null ? $ : $.run(PreviewPublish.make(selectionOf($.props.threadId, $.model, scope)))
    },
    ClickedPublish: $ => {
      const scope = scopeOf($.model)
      if (scope === null || $.model.busy) return $
      return $.evolve({ busy: true, error: '', notice: '', copied: false, qr: null, qrOpen: false }).run(
        PublishPage.make({ ...selectionOf($.props.threadId, $.model, scope), expiry: $.model.expiry }),
      )
    },
    // The range, the summary and the hidden messages stay as picked: publishing again or downloading takes the same page.
    Published: ($, { url, copied, links, now }) =>
      $.evolve({
        busy: false,
        published: url,
        copied,
        links: [...links],
        now,
        notice: copied ? 'Published and copied.' : 'Published. This browser refused the clipboard: copy the link below.',
      }),
    ClickedCopy: $ => ($.model.published === null ? $ : $.run(CopyPublished.make({ url: $.model.published }))),
    Copied: ($, { copied }) => (copied ? $.evolve({ copied: true }) : $.evolve({ error: 'This browser refused the clipboard: select the link and copy it.' })),
    ToggledQr: $ => {
      if ($.model.published === null) return $
      if ($.model.qrOpen) return $.evolve({ qrOpen: false })
      return $.evolve({ qrOpen: true, qr: null }).run(MakePublishQr.make({ url: $.model.published }))
    },
    QrReady: ($, { qr }) => $.evolve({ qr }),
    ClickedDownload: $ => {
      const scope = scopeOf($.model)
      if (scope === null || $.model.busy) return $
      return $.evolve({ busy: true, error: '', notice: '' }).run(DownloadPage.make(selectionOf($.props.threadId, $.model, scope)))
    },
    Downloaded: $ => $.evolve({ busy: false, notice: 'Downloaded. That file cannot be revoked.' }),
    ClickedRevoke: ($, { id }) => ($.model.busy ? $ : $.evolve({ error: '' }).run(RevokePage.make({ thread: $.props.threadId, id }))),
    Revoked: $ => $,
    ClickedReset: ($, { id }) => ($.model.busy ? $ : $.evolve({ error: '' }).run(ResetPage.make({ thread: $.props.threadId, id, expiry: $.model.expiry }))),
    ResetConfirmed: $ => $,
    Reissued: ($, { url, copied, links, now }) =>
      $.evolve({
        busy: false,
        published: url,
        copied,
        qr: null,
        qrOpen: false,
        links: [...links],
        now,
        notice: copied
          ? 'Reset and copied: the old link no longer opens.'
          : 'Reset: the old link no longer opens. This browser refused the clipboard: copy the new link below.',
      }),
    Listed: ($, { links, now }) => $.evolve({ links: [...links], now, busy: false, notice: 'Revoked: the page no longer opens.' }),
    Cancelled: $ => $,
    Failed: ($, { message }) => $.evolve({ busy: false, generating: false, error: message }),
    Retried: $ => $.evolve({ error: '' }).run(LoadPublish.make({ thread: $.props.threadId, from: $.props.from })),
  },
  view: (h, model) => {
    if (model.status === 'unavailable')
      return h.div
        .class(styles.body)
        .attr('data-publish', 'tab')
        .children(h.p.class(styles.note).attr('data-publish', 'unavailable').attr('role', 'status').children(model.why))
    if (model.preview === null)
      return h.div
        .class(styles.body)
        .attr('data-publish', 'tab')
        .attr('aria-busy', String(model.error === ''))
        .children(
          model.error === ''
            ? h.p.class(styles.note).children('Reading the thread…')
            : PanelParts.failedRead(h, { title: 'Couldn’t read the thread. Nothing was published.', reason: model.error, retry: PublishMessage.Retried() }),
        )
    return h.div
      .class(classes(styles.body))
      .attr('data-publish', 'tab')
      .children(...readyView(h, model, model.preview), model.error !== '' && h.p.class(styles.error).attr('role', 'alert').children(model.error))
  },
})

/** The Publish tab with its commands, as Share draws it. */
export const PublishTab = publishComponent.pipe(
  Component.provide(
    [
      LoadPublish.layer,
      PreviewPublish.layer,
      GenerateSummary.layer,
      PublishPage.layer,
      CopyPublished.layer,
      MakePublishQr.layer,
      DownloadPage.layer,
      RevokePage.layer.pipe(Layer.provide(PageDialog.layer)),
      ResetPage.layer.pipe(Layer.provide(PageDialog.layer)),
    ],
    { local: true },
  ),
)
