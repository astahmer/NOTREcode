import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { runtimeInfo } from '@notrecode/web-plugin/runtime-info'
import { queryAnswers } from '@notrecode/web-plugin/query-answers'
import { truncate } from '@notrecode/web-plugin/design'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { describeError } from '@notrecode/web-plugin/errors'
import { Clock, Effect, Layer, Option, Schema, Stream } from 'effect'
import { InstallationVersion, installationVersion, type IncomingRevision, UpdateApplied, type UpdateCheckout, UpdateStatus } from '../contracts.ts'
import { UpdateCalls } from './update-calls.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { RestartFailure, serveRestart, ServeRestarted, ServerUptime } from '@notrecode/runtime-contracts/serve-restart'

/**
 * Update NOTREcode (owner round 9, ported from dshfiles' Settings › Update DSH): the revisions the checkout notrecode runs
 * from is behind its remote branch (`installation.updates`), Check for updates (`installation.fetchUpdates`, a person's
 * press), and Update… (`installation.update`, after the page dialog's confirmation). Nothing restarts or is pushed by
 * itself: once updated, the panel names the install and restart that finish the update, and Restart server
 * (`serve.restart`, VS Code's "Restart to Update") hands the port to the new build without cutting a turn.
 *
 * Laid out after VS Code's and Raycast's update panes (plugins/plugin-manager/README.md): what this installation
 * runs leads (`installation.version`: the version, the commit linked, its age), then whether it is up to date. A checkout
 * the panel cannot read is one line under that with Retry, and git's own words stay behind a Details disclosure.
 */

export const UpdateMessage = UiSchema.TaggedEnum({
  /** `installation.version`, or `null` when that read failed: the panel then leads with the status alone. */
  LoadedVersion: { version: Schema.NullOr(InstallationVersion) },
  /** `runtime.info`'s uptime, or `null` when this page's server records none or the read failed. */
  LoadedUptime: { uptime: Schema.NullOr(ServerUptime) },
  /** `now` is the clock at the answer, so "fetched 3 h ago" reads against the same moment in every render. */
  Loaded: { status: UpdateStatus, now: Schema.Int },
  /** The same answer the rail badge reads (`updatePanel.badge`), as it changes: the panel never shows another count. */
  Refreshed: { status: UpdateStatus, now: Schema.Int },
  Failed: { message: Schema.String },
  ClickedCheck: {},
  /** Read the checkout again after a read that failed. */
  ClickedRetry: {},
  ClickedUpdate: {},
  ConfirmedUpdate: {},
  CancelledUpdate: {},
  /** Set the checkout's local changes aside (`installation.keepLocalChanges`), so Update can move it. */
  ClickedKeep: {},
  /** Drop asks first; only its confirmation drops. */
  ClickedDrop: {},
  ConfirmedDrop: {},
  CancelledDrop: {},
  Applied: { applied: UpdateApplied, now: Schema.Int },
  ClickedRestart: {},
  Restarted: { restarted: ServeRestarted },
  /** `serve.restartFailure`: the last restart whose next server stopped before it served, or `null`. */
  LoadedRestartFailure: { failure: Schema.NullOr(RestartFailure) },
  /** The page reconnected to a new server (a restart or takeover): version and uptime are read again. */
  Reconnected: {},
})

type Message = typeof UpdateMessage.Type

const answer = (status: UpdateStatus) => Effect.map(Clock.currentTimeMillis, now => UpdateMessage.Loaded({ status, now }))

const decodeStatus = Schema.decodeUnknownOption(UpdateStatus)

/**
 * `installation.updates` as the rail badge reads it (`queryAnswers`: once connected, then on each `installation.watch`). The
 * panel read it once when it opened, so a fetch made elsewhere (another workspace of the same repository, the landing
 * queue) moved the badge and left the panel saying "up to date" beside it (owner 2026-12-11).
 */
const statusAnswers = queryAnswers({ operation: 'installation.updates', watch: 'installation.watch', watchSnapshot: false }).pipe(
  Stream.flatMap(answer => Stream.fromIterable(Option.toArray(decodeStatus(answer)))),
  Stream.mapEffect(status => Effect.map(Clock.currentTimeMillis, now => UpdateMessage.Refreshed({ status, now }))),
)

const decodeFailure = Schema.decodeUnknownOption(Schema.NullOr(RestartFailure))

/**
 * `serve.restartFailure` as it changes: a restart pressed here answers once the next server is started, and the old server
 * records that it stopped only afterwards, so the panel reads it again while open (owner 2026-12-14: a failed restart
 * left the panel saying "restart the server to run it").
 */
const failureAnswers = queryAnswers({ operation: 'serve.restartFailure' }).pipe(
  Stream.flatMap(answer => Stream.fromIterable(Option.toArray(decodeFailure(answer)))),
  Stream.map(failure => UpdateMessage.LoadedRestartFailure({ failure })),
)

/** The page reconnected to a new server: its version and uptime are read again. */
const reconnectAnswers = Stream.unwrap(
  KernelClient.use(client =>
    Effect.succeed(
      client.status.pipe(
        Stream.drop(1),
        Stream.filter(status => status === 'connected'),
        Stream.map(() => UpdateMessage.Reconnected()),
      ),
    ),
  ),
)

/** `installation.updates`: what the checkout is behind, as last fetched. */
export class LoadStatus extends Command.Service<LoadStatus>()('update-island/LoadStatus', {
  args: {},
  success: UpdateMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        UpdateCalls.read(client).pipe(
          Effect.flatMap(answer),
          Effect.catch(error => Effect.succeed(UpdateMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** `installation.version`: what this installation runs, read once when the panel opens. */
export class LoadVersion extends Command.Service<LoadVersion>()('update-island/LoadVersion', {
  args: {},
  success: UpdateMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(installationVersion, {}).pipe(
          Effect.map(version => UpdateMessage.LoadedVersion({ version })),
          Effect.orElseSucceed(() => UpdateMessage.LoadedVersion({ version: null })),
        )
    }),
  )
}

const decodeUptime = Schema.decodeUnknownEffect(Schema.Struct({ uptime: Schema.NullOr(ServerUptime) }))

/** `runtime.info`: how long the server has served and the updates it took in since its cold start. */
export class LoadUptime extends Command.Service<LoadUptime>()('update-island/LoadUptime', {
  args: {},
  success: UpdateMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        runtimeInfo(client).pipe(
          Effect.flatMap(decodeUptime),
          Effect.map(info => UpdateMessage.LoadedUptime({ uptime: info.uptime })),
          Effect.orElseSucceed(() => UpdateMessage.LoadedUptime({ uptime: null })),
        )
    }),
  )
}

/** `installation.fetchUpdates`: only a person's press fetches. */
export class FetchUpdates extends Command.Service<FetchUpdates>()('update-island/FetchUpdates', {
  args: {},
  success: UpdateMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        UpdateCalls.check(client).pipe(
          Effect.flatMap(answer),
          Effect.catch(error => Effect.succeed(UpdateMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** Update asks first, in the page dialog: it moves the checkout the server runs from. */
export class AskUpdate extends Command.Service<AskUpdate>()('update-island/AskUpdate', {
  args: { behind: Schema.Int, branch: Schema.String },
  success: UpdateMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ behind, branch }: { readonly behind: number; readonly branch: string }) =>
        UpdateCalls.ask<Message>(dialogs, {
          behind,
          branch,
          yes: UpdateMessage.ConfirmedUpdate(),
          no: UpdateMessage.CancelledUpdate(),
          busy: message => UpdateMessage.Failed({ message }),
        })
    }),
  )
}

/** `installation.update`: the fast-forward the person confirmed. */
export class ApplyUpdate extends Command.Service<ApplyUpdate>()('update-island/ApplyUpdate', {
  args: {},
  success: UpdateMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        UpdateCalls.apply(client).pipe(
          Effect.flatMap(applied => Effect.map(Clock.currentTimeMillis, now => UpdateMessage.Applied({ applied, now }))),
          Effect.catch(error => Effect.succeed(UpdateMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** `installation.keepLocalChanges`: the local changes set aside, then the status it leaves. */
export class KeepChanges extends Command.Service<KeepChanges>()('update-island/KeepChanges', {
  args: {},
  success: UpdateMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        UpdateCalls.keep(client).pipe(
          Effect.flatMap(kept => answer(kept.status)),
          Effect.catch(error => Effect.succeed(UpdateMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** Drop asks first, in the page dialog, naming the files it drops. */
export class AskDrop extends Command.Service<AskDrop>()('update-island/AskDrop', {
  args: { files: Schema.Array(Schema.String) },
  success: UpdateMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ files }: { readonly files: ReadonlyArray<string> }) =>
        UpdateCalls.askDrop<Message>(dialogs, {
          files,
          yes: UpdateMessage.ConfirmedDrop(),
          no: UpdateMessage.CancelledDrop(),
          busy: message => UpdateMessage.Failed({ message }),
        })
    }),
  )
}

/** `installation.dropLocalChanges` with confirm: the drop the person confirmed. */
export class DropChanges extends Command.Service<DropChanges>()('update-island/DropChanges', {
  args: {},
  success: UpdateMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        UpdateCalls.drop(client).pipe(
          Effect.flatMap(dropped => answer(dropped.status)),
          Effect.catch(error => Effect.succeed(UpdateMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** `serve.restart`: the new server takes the port over; this page reconnects to it on its own. */
export class RestartServer extends Command.Service<RestartServer>()('update-island/RestartServer', {
  args: {},
  success: UpdateMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(serveRestart, {}).pipe(
          Effect.map(restarted => UpdateMessage.Restarted({ restarted })),
          Effect.catch(error => Effect.succeed(UpdateMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

const styles = {
  failed: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    marginTop: 1,
    padding: 1.25,
    borderRadius: 'md',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'danger',
    backgroundColor: 'danger-subtle',
  }),
  failedTitle: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium', color: 'danger', overflowWrap: 'anywhere' }),
  // The dock draws a panel edge to edge: the panel keeps its own margin.
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
  }),
  head: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  version: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 1, margin: 0 }),
  versionName: css.class({ fontSize: 'md', fontWeight: 'semibold', color: 'fg' }),
  versionFact: css.class({ fontSize: 'xs', color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  commit: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    fontFamily: 'mono',
    fontSize: 'xs',
    color: 'accent-ink',
    phone: { minWidth: 'tap', minHeight: 'tap', justifyContent: 'center' },
  }),
  unreadable: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, margin: 0, fontSize: 'sm', color: 'fg-muted' }),
  headline: css.class({ flex: '1 1 16rem', minWidth: 0, margin: 0, fontSize: 'sm', fontWeight: 'medium' }),
  done: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium' }),
  facts: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    gap: 0.75,
    margin: 0,
    padding: 0,
    listStyle: 'none',
    color: 'fg-muted',
    fontSize: 'xs',
    overflowWrap: 'anywhere',
  }),
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  heading: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  list: css.class({
    display: 'flex',
    flexDirection: 'column',
    margin: 0,
    padding: 0,
    listStyle: 'none',
    maxHeight: '256px',
    overflowY: 'auto',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
  }),
  row: css.class({
    display: 'flex',
    alignItems: 'baseline',
    gap: 1,
    minWidth: 0,
    paddingBlock: 0.5,
    paddingInline: 1,
    fontSize: 'xs',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  id: css.class({ flex: 'none', fontFamily: 'mono', color: 'fg-muted' }),
  idLink: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    flex: 'none',
    fontFamily: 'mono',
    color: 'accent-ink',
    textUnderlineOffset: '2px',
    phone: { minWidth: 'tap', minHeight: 'tap', justifyContent: 'center' },
  }),
  subject: css.class({ flex: '1 1 auto', minWidth: 0 }),
  author: css.class({
    flex: '0 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    textOverflow: 'ellipsis',
    color: 'fg-muted',
    phone: { display: 'none' },
  }),
  // The row's date sits at its right end and gives way to nothing: the subject, then the author, truncate before it.
  age: css.class({ flex: 'none', color: 'fg-subtle', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', cursor: 'default' }),
  // A pair list like DSH's update card; a sidebar-wide pane stacks each pair, or the label column leaves the value 18 ch.
  impact: css.class({
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr)',
    columnGap: 1.5,
    rowGap: 0.25,
    margin: 0,
    fontSize: 'xs',
    paneTight: { gridTemplateColumns: 'minmax(0, 1fr)', columnGap: 0, rowGap: 0 },
  }),
  term: css.class({ color: 'fg-muted' }),
  value: css.class({ margin: 0, minWidth: 0, overflowWrap: 'anywhere' }),
  hand: css.class({ fontSize: 'xs', '& > summary': { cursor: 'pointer', color: 'fg-muted', phone: { minHeight: 'tap' } } }),
  commands: css.class({
    marginTop: 0.5,
    marginBottom: 0,
    padding: 1,
    overflowX: 'auto',
    borderRadius: 'md',
    backgroundColor: 'bg-sidebar',
    fontFamily: 'mono',
    fontSize: 'xs',
  }),
}

const UpdateModel = Schema.Struct({
  version: Schema.NullOr(InstallationVersion),
  uptime: Schema.NullOr(ServerUptime),
  status: Schema.NullOr(UpdateStatus),
  now: Schema.Int,
  /** What the panel is waiting on: `''` at rest. */
  busy: Schema.Literals(['', 'read', 'fetch', 'apply', 'keep', 'drop', 'restart']),
  error: Schema.String,
  applied: Schema.NullOr(UpdateApplied),
  restarted: Schema.NullOr(ServeRestarted),
  restartFailure: Schema.NullOr(RestartFailure),
})

type UpdateModel = typeof UpdateModel.Type

const UpdateDef = Html.component({ name: 'UpdateNotrecode', model: UpdateModel, message: UpdateMessage, events: IslandEvents })

const headlineOf = (status: UpdateStatus | null) => {
  if (status === null) return 'Reading the NOTREcode checkout…'
  if (status.checkout === null) return 'No checkout to update'
  if (status.unavailable !== null) return 'Not checked yet'
  const tracking = `${status.checkout.remote}/${status.checkout.branch}`
  if (status.behind === 0 && status.ahead > 0) return `Local checkout ahead of ${tracking}`
  if (status.behind === 0) return `notrecode is up to date with ${tracking}`
  // The title names the step a person takes: this panel cannot move a checkout it cannot fast-forward (a jj checkout with
  // local work, uncommitted edits), and a disabled Update under a title saying "then Update" is a dead end (#19).
  const revisions = TextKit.plural({ count: status.behind, one: 'new revision' })
  return status.canApply || localChangesOnly(status)
    ? `${revisions} for notrecode: review them, then Update`
    : `${revisions} for notrecode: review them, then update by hand`
}

/** Only local changes hold the update back: Keep and Drop clear them from the panel. */
const localChangesOnly = (status: UpdateStatus) => status.behind > 0 && status.ahead === 0 && status.changed.length > 0

/** Where the checkout is and what it follows: DSH's facts line under the headline. */
const factsView = UpdateDef.fragment((h, model: UpdateModel, status: UpdateStatus) => {
  const checkout = status.checkout
  if (checkout === null) return []
  return h.ul
    .class(styles.facts)
    .attr('id', 'update-facts')
    .attr('aria-label', 'Checkout')
    .children(
      h.li.children(checkout.directory),
      h.li.children(`· ${checkout.remote}/${checkout.branch} · at `, checkoutCommit(h, model, checkout)),
      h.li.children(
        `· ${status.fetchedAt === null ? 'never fetched here' : `fetched ${TextKit.age({ now: model.now, at: status.fetchedAt, style: 'detail' })}`}`,
      ),
    )
})

/** A commit as the version line shows it: its short id, linked to its page when there is one, then its age. */
const commitChip = UpdateDef.fragment((h, model: UpdateModel, commit: { readonly short: string; readonly url: string | null; readonly at: number | null }) => {
  const id =
    commit.url === null
      ? h.span.class(styles.commit).children(commit.short)
      : h.a.attr('href', commit.url).attr('target', '_blank').attr('rel', 'noreferrer noopener').class(styles.commit).children(commit.short)
  if (commit.at === null || model.now === 0) return [id]
  // The space reads in a line of text; a flex row drops it and keeps its own gap.
  return [id, ' ', h.span.class(styles.versionFact).children(TextKit.age({ now: model.now, at: commit.at, style: 'detail' }))]
})

/** The checkout's head as a commit chip, linked on the remote it follows. */
const checkoutCommit = UpdateDef.fragment((h, model: UpdateModel, checkout: UpdateCheckout) =>
  commitChip(h, model, {
    short: checkout.head,
    url: checkout.repositoryUrl === null ? null : `${checkout.repositoryUrl}/commit/${checkout.head}`,
    at: checkout.headAt,
  }),
)

/**
 * Why Update… cannot run while revisions wait, in one line: the checkout's own reason (`installation.updates`'s
 * `blocked`), or, when it names none, the next step a person takes instead of a grey button with no explanation.
 */
const blockedOf = (status: UpdateStatus): string | null => {
  if (status.canApply || status.behind === 0 || localChangesOnly(status)) return null
  if (status.blocked !== null) return status.blocked
  return status.commands.length === 0
    ? 'This checkout cannot be updated from here: `notre upgrade` updates this kind of install.'
    : 'This checkout cannot be fast-forwarded from here: update it by hand with the commands below.'
}

/** `HH:MM` in the reader's zone for a local deadline. */
const clockOf = (at: number | null): string => {
  if (at === null) return ''
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** One revision row: short id (linked on GitHub), subject, author and age. */
const revisionRow = UpdateDef.fragment((h, model: UpdateModel, input: { readonly repository: string | null; readonly revision: IncomingRevision }) => {
  const revision = input.revision
  const repository = input.repository
  const id =
    repository === null
      ? h.span.class(styles.id).children(revision.short)
      : h.a
          .attr('href', `${repository}/commit/${revision.commit}`)
          .attr('target', '_blank')
          .attr('rel', 'noreferrer noopener')
          .class(styles.idLink)
          .children(revision.short)
  return h.li
    .key(revision.commit)
    .class(styles.row)
    .attr('data-revision', revision.short)
    .children(
      id,
      h.span.class(`${styles.subject} ${truncate}`).attr('data-tip', revision.subject).attr('data-tip-when', 'cut').children(revision.subject),
      h.span.class(styles.author).attr('data-tip', revision.author).attr('data-tip-when', 'cut').children(revision.author),
      h.time
        .attr('datetime', new Date(revision.at).toISOString())
        .attr('data-part', 'revision-age')
        .attr('data-tip', TextKit.fullDate({ at: revision.at }))
        .attr('aria-label', TextKit.fullDate({ at: revision.at }))
        .class(styles.age)
        .children(TextKit.age({ now: model.now, at: revision.at, style: 'row' })),
    )
})

/** The incoming revisions, newest first, then what taking them changes. */
const incomingView = UpdateDef.fragment((h, model: UpdateModel, status: UpdateStatus) => {
  // Each id opens the revision on the remote this checkout follows; another remote's page is nobody's to guess.
  const repository = status.checkout?.repositoryUrl ?? null
  return h.div.class(styles.section).children(
    h.h3.class(styles.heading).children('What’s new'),
    h.ul
      .attr('id', 'update-incoming')
      .attr('aria-label', 'What’s new')
      .class(styles.list)
      .children(...status.incoming.map(revision => revisionRow(h, model, { repository, revision }))),
    status.behind > status.incoming.length ? h.p.class(panelClasses.note).children(`and ${status.behind - status.incoming.length} more`) : [],
    h.dl
      .class(styles.impact)
      .attr('id', 'update-impact')
      .children(
        h.dt.class(styles.term).children('Files'),
        h.dd.class(styles.value).children(String(status.files)),
        h.dt.class(styles.term).children('Installs'),
        h.dd.class(styles.value).children(status.installs ? 'dependencies changed: pnpm install' : 'nothing'),
        h.dt.class(styles.term).children('Build'),
        h.dd.class(styles.value).children('runs after the update'),
        h.dt.class(styles.term).children('Restart'),
        h.dd.class(styles.value).children('needed afterwards: the server keeps the code it started with'),
      ),
  )
})

/** Commits the checkout holds that the server does not run yet, in the same rows as the incoming ones. */
const notRunningView = UpdateDef.fragment((h, model: UpdateModel, status: UpdateStatus) => {
  const repository = status.checkout?.repositoryUrl ?? null
  return h.div.class(styles.section).children(
    h.h3.class(styles.heading).children('Waiting for restart'),
    h.ul
      .attr('id', 'update-not-running')
      .attr('aria-label', 'Waiting for restart')
      .class(styles.list)
      .children(...status.notRunning.map(revision => revisionRow(h, model, { repository, revision }))),
    status.restart > status.notRunning.length ? h.p.class(panelClasses.note).children(`and ${status.restart - status.notRunning.length} more`) : [],
  )
})

/**
 * The checkout's head when the server runs another build: an update landed in the checkout, and the server keeps the
 * code it started with until a restart (owner 2026-12-11: the card read the server's commit, 3 h old, as a stale answer).
 */
const checkoutAhead = (model: UpdateModel, version: InstallationVersion): UpdateCheckout | null => {
  const checkout = model.status?.checkout ?? null
  if (checkout === null || version.commit === null) return null
  return version.commit.startsWith(checkout.head) || checkout.head.startsWith(version.commit) ? null : checkout
}

/** The last restart stopped before it served: what it said, what to do, and a Retry that restarts again. */
const restartFailedView = UpdateDef.fragment((h, model: UpdateModel, failure: RestartFailure) => {
  const target = failure.target ?? model.status?.checkout?.head ?? null
  return h.div
    .class(styles.failed)
    .attr('id', 'update-restart-failed')
    .attr('role', 'alert')
    .children(
      h.p.class(styles.failedTitle).children(`Restart${target === null ? '' : ` to ${target}`} failed: ${failure.error}`),
      failure.hint === '' ? [] : h.p.class(panelClasses.note).children(failure.hint),
      h.div.class(styles.head).children(
        Button(h, { props: { type: 'button', disabled: model.busy !== '' }, onPress: UpdateMessage.ClickedRestart() })
          .attr('data-update-action', 'retry-restart')
          .class(buttonClasses.secondarySm)
          .children(model.busy === 'restart' ? 'Restarting…' : 'Retry restart'),
        h.span
          .class(styles.versionFact)
          .children(`${TextKit.age({ now: model.now === 0 ? failure.at : model.now, at: failure.at, style: 'detail' })} · ${failure.log}`),
      ),
    )
})

/** The built `notre` command is older than the checkout: how far, and what builds it again. */
const olderCommandView = UpdateDef.fragment((h, _model: UpdateModel, command: NonNullable<InstallationVersion['command']>) =>
  h.p
    .class(panelClasses.note)
    .attr('id', 'update-command-older')
    .attr('role', 'status')
    .children(
      `The built notre command is ${command.behind === null ? 'older than' : `${TextKit.plural({ count: command.behind, one: 'change' })} behind`} this checkout. ${command.next}`,
    ),
)

/** What this installation runs, VS Code's About line: the version, the commit it was built from (linked), and its age. */
const versionView = UpdateDef.fragment((h, model: UpdateModel, version: InstallationVersion) => {
  const ahead = checkoutAhead(model, version)
  const plan = model.status?.restartPlan ?? null
  const waiting = (model.status?.restart ?? 0) > 0 || ahead !== null
  const when =
    plan === null ? null : plan.whenIdle || plan.by === null ? 'restarts by itself when no agent is working' : `restarts by itself by ${clockOf(plan.by)}`
  return h.div.children(
    versionLine(h, model, version),
    version.command === undefined ? [] : olderCommandView(h, model, version.command),
    model.restartFailure === null ? [] : restartFailedView(h, model, model.restartFailure),
    waiting === false
      ? []
      : h.div
          .class(styles.head)
          .attr('id', 'update-restart-needed')
          .children(
            when === null ? [] : h.p.class(panelClasses.note).attr('role', 'status').children(when),
            // An update applied here offers its own Restart server below, and a failed restart its Retry.
            model.restarted === null && model.applied === null && model.restartFailure === null
              ? Button(h, { props: { type: 'button', disabled: model.busy !== '' }, onPress: UpdateMessage.ClickedRestart() })
                  .attr('data-update-action', 'restart-running')
                  .class(buttonClasses.secondarySm)
                  .children(model.busy === 'restart' ? 'Restarting…' : 'Restart server')
              : [],
          ),
  )
})

/** `up 3h 05m · 1 restart · 12 reloads`: a count that is zero is left out. */
export const uptimeFact = (options: { readonly uptime: ServerUptime; readonly now: number }): string =>
  [
    `up ${TextKit.elapsed({ since: options.uptime.since, now: options.now })}`,
    options.uptime.restarts === 0 ? null : TextKit.plural({ count: options.uptime.restarts, one: 'restart' }),
    options.uptime.reloads === 0 ? null : TextKit.plural({ count: options.uptime.reloads, one: 'reload' }),
  ]
    .filter(part => part !== null)
    .join(' · ')

const latestCommit = UpdateDef.fragment((h, model: UpdateModel) => {
  const status = model.status
  if (status === null || status.checkout === null || status.unavailable !== null) return 'unknown'
  if (status.behind === 0) return status.ahead === 0 ? checkoutCommit(h, model, status.checkout) : 'unknown'
  const latest = status.incoming[0]
  if (latest === undefined) return 'unknown'
  const repository = status.checkout.repositoryUrl
  return commitChip(h, model, {
    short: latest.short,
    url: repository === null ? null : `${repository}/commit/${latest.commit}`,
    at: latest.at,
  })
})

const versionLine = UpdateDef.fragment((h, model: UpdateModel, version: InstallationVersion) =>
  h.p
    .class(styles.version)
    .attr('id', 'update-version')
    .children(
      h.span.class(styles.versionName).children(`Running NOTREcode ${version.version}`),
      version.commit === null
        ? []
        : commitChip(h, model, {
            short: version.commit.slice(0, 8),
            url: version.commitUrl,
            at: version.releasedAt === null ? null : Date.parse(version.releasedAt),
          }),
      h.span.attr('id', 'update-latest').class(styles.versionFact).children('Latest fetched ', latestCommit(h, model)),
      model.uptime === null || model.now === 0
        ? []
        : h.span
            .class(styles.versionFact)
            .attr('id', 'update-uptime')
            .children(uptimeFact({ uptime: model.uptime, now: model.now })),
    ),
)

/** A checkout the panel could not read: one line and Retry, with git's own words behind Details. */
const unreadableView = UpdateDef.fragment((h, model: UpdateModel) =>
  h.div
    .class(styles.section)
    .attr('id', 'update-unreadable')
    .children(
      h.p.class(styles.unreadable).children(
        'The checkout could not be read, so updates are not checked here.',
        Button(h, { props: { type: 'button', disabled: model.busy !== '' }, onPress: UpdateMessage.ClickedRetry() })
          .attr('data-update-action', 'retry')
          .class(buttonClasses.secondarySm)
          .children('Retry'),
      ),
      h.details
        .class(styles.hand)
        .attr('id', 'update-unreadable-detail')
        .children(h.summary.children('Details'), h.pre.class(styles.commands).children(model.error)),
    ),
)

/** The working copy's changes that hold the update back, with Keep (set aside) and Drop… (asks first). */
const localChangesView = UpdateDef.fragment((h, model: UpdateModel, status: UpdateStatus) => {
  const shown = status.changed.slice(0, 3)
  const more = status.changed.length > shown.length ? ` and ${status.changed.length - shown.length} more` : ''
  return h.div
    .class(styles.head)
    .attr('id', 'update-local-changes')
    .children(
      h.p
        .class(panelClasses.note)
        .attr('role', 'status')
        .children(`Local changes in ${shown.join(', ')}${more}`),
      Button(h, { props: { type: 'button', disabled: model.busy !== '' }, onPress: UpdateMessage.ClickedKeep() })
        .attr('data-update-action', 'keep')
        .class(buttonClasses.secondarySm)
        .children(model.busy === 'keep' ? 'Keeping…' : 'Keep in a revision'),
      Button(h, { props: { type: 'button', disabled: model.busy !== '' }, onPress: UpdateMessage.ClickedDrop() })
        .attr('data-update-action', 'drop')
        .class(buttonClasses.danger)
        .children(model.busy === 'drop' ? 'Dropping…' : 'Drop…'),
    )
})

const checkView = UpdateDef.fragment((h, model: UpdateModel, status: UpdateStatus) => {
  const busy = model.busy !== ''
  // Only an update running holds the update back: a read or a check in flight is no reason to hide the button that the
  // next answer will enable, and its press asks first and re-reads the checkout before it moves anything.
  const applying = model.busy === 'apply'
  const blocked = blockedOf(status)
  return h.div.class(styles.card).children(
    h.div.class(styles.head).children(
      h.p.class(styles.headline).attr('id', 'update-headline').children(headlineOf(status)),
      Button(h, { props: { type: 'button', disabled: busy || status.checkout === null }, onPress: UpdateMessage.ClickedCheck() })
        .attr('data-update-action', 'check')
        .class(buttonClasses.secondarySm)
        .children(model.busy === 'fetch' ? 'Checking…' : 'Check for updates'),
      Button(h, { props: { type: 'button', disabled: applying || !status.canApply }, onPress: UpdateMessage.ClickedUpdate() })
        .attr('data-update-action', 'apply')
        .class(buttonClasses.primarySm)
        .children(model.busy === 'apply' ? 'Updating and building…' : 'Update…'),
    ),
    factsView(h, model, status),
    status.unavailable === null ? [] : h.p.class(panelClasses.note).attr('id', 'update-unavailable').children(status.unavailable),
    blocked === null ? [] : h.p.class(panelClasses.note).attr('id', 'update-blocked').attr('role', 'status').children(blocked),
    localChangesOnly(status) ? localChangesView(h, model, status) : [],
    status.incoming.length === 0 ? [] : incomingView(h, model, status),
    status.notRunning.length === 0 ? [] : notRunningView(h, model, status),
    status.commands.length === 0 || status.behind === 0
      ? []
      : h.details
          .class(styles.hand)
          .attr('id', 'update-by-hand')
          .children(h.summary.children('Update by hand'), h.pre.class(styles.commands).children(status.commands.join('\n'))),
  )
})

/** What the update did, the install and restart that finish it, and Restart server once the build is in place. */
const appliedView = UpdateDef.fragment((h, model: UpdateModel, applied: UpdateApplied) =>
  h.section
    .class(styles.card)
    .attr('id', 'update-applied')
    .attr('aria-label', 'Last update')
    .children(
      h.div.class(styles.head).children(
        h.p
          .class(styles.done)
          .attr('role', 'status')
          .children(
            `Updated ${applied.from} → ${applied.to}: ${TextKit.plural({ count: applied.count, one: 'revision' })}${applied.ran.length === 0 ? '' : `, ran ${applied.ran.join(', then ')}`}`,
          ),
        model.restarted === null
          ? Button(h, { props: { type: 'button', disabled: model.busy !== '' }, onPress: UpdateMessage.ClickedRestart() })
              .attr('data-update-action', 'restart')
              .class(buttonClasses.primarySm)
              .children(model.busy === 'restart' ? 'Restarting…' : 'Restart server')
          : [],
      ),
      model.restarted === null
        ? []
        : h.p
            .class(panelClasses.note)
            .attr('id', 'update-restarted')
            .attr('role', 'status')
            .children('The new server took over; turns in progress finish on the old one, and this page reconnects on its own.'),
      applied.problem === null ? [] : PanelParts.error(h, { message: applied.problem, id: 'update-problem' }),
      applied.problem === null ? [] : h.pre.class(styles.commands).attr('id', 'update-next').children(applied.next.join('\n')),
    ),
)

export const UpdateNotrecodeNoDeps = UpdateDef.make({
  init: $ =>
    $.set({ version: null, uptime: null, status: null, now: 0, busy: 'read', error: '', applied: null, restarted: null, restartFailure: null }).run(
      LoadVersion.make(),
      LoadUptime.make(),
      LoadStatus.make(),
    ),
  update: {
    LoadedVersion: ($, { version }) => $.evolve({ version }),
    LoadedUptime: ($, { uptime }) => $.evolve({ uptime }),
    Loaded: ($, { status, now }) => $.evolve({ status, now, busy: '', error: '' }),
    // A press in flight answers for itself; a background answer never overwrites what it is about to say.
    Refreshed: ($, { status, now }) => ($.model.busy === '' ? $.evolve({ status, now }) : $.evolve({})),
    ClickedRetry: $ => $.evolve({ busy: 'read', error: '' }).run(LoadStatus.make()),
    Failed: ($, { message }) => $.evolve({ busy: '', error: message }),
    ClickedCheck: $ => $.evolve({ busy: 'fetch', error: '' }).run(FetchUpdates.make()),
    ClickedUpdate: $ => {
      const status = $.model.status
      if (status === null || !status.canApply) return $.evolve({})
      return $.evolve({ busy: 'apply', error: '' }).run(
        AskUpdate.make({ behind: status.behind, branch: `${status.checkout?.remote ?? 'origin'}/${status.checkout?.branch ?? 'main'}` }),
      )
    },
    ConfirmedUpdate: $ => $.run(ApplyUpdate.make()),
    CancelledUpdate: $ => $.evolve({ busy: '' }),
    ClickedKeep: $ => $.evolve({ busy: 'keep', error: '' }).run(KeepChanges.make()),
    ClickedDrop: $ => {
      const status = $.model.status
      if (status === null || status.changed.length === 0) return $.evolve({})
      return $.evolve({ busy: 'drop', error: '' }).run(AskDrop.make({ files: status.changed }))
    },
    ConfirmedDrop: $ => $.run(DropChanges.make()),
    CancelledDrop: $ => $.evolve({ busy: '' }),
    Applied: ($, { applied, now }) => $.evolve({ applied, status: applied.status, now, busy: '', error: '' }),
    ClickedRestart: $ => $.evolve({ busy: 'restart', error: '' }).run(RestartServer.make()),
    Restarted: ($, { restarted }) => $.evolve({ restarted, busy: '', error: '', restartFailure: null }),
    // A new failure clears the "took over" line it contradicts.
    LoadedRestartFailure: ($, { failure }) => (failure === null ? $.evolve({ restartFailure: null }) : $.evolve({ restartFailure: failure, restarted: null })),
    Reconnected: $ => $.run(LoadVersion.make(), LoadUptime.make()),
  },
  subscriptions: () => [
    Subscription.make('status', statusAnswers),
    Subscription.make('restart-failure', failureAnswers),
    Subscription.make('reconnect', reconnectAnswers),
  ],
  view: (h, model) =>
    h.div.children(
      h.section
        .attr('id', 'update-panel')
        .attr('aria-busy', String(model.busy !== ''))
        .attr('data-panel-page', '')
        .class(panelClasses.pageLane)
        .children(
          PanelParts.header(h, { title: 'Update NOTREcode' }),
          model.version === null ? [] : h.div.class(styles.card).children(versionView(h, model, model.version)),
          // A read that never answered is a state of the checkout, not a failure of a press: it sits under the version.
          model.status === null ? (model.error === '' ? PanelParts.loading(h, { label: headlineOf(null), rows: 2 }) : unreadableView(h, model)) : [],
          model.status === null || model.error === '' ? [] : PanelParts.error(h, { message: model.error, id: 'update-error' }),
          model.status === null ? [] : checkView(h, model, model.status),
          model.applied === null ? [] : appliedView(h, model, model.applied),
        ),
    ),
})

/** Update NOTREcode on Effect UI: its reads and writes go through the page's connection, its question through the page dialog. */
export const UpdateNotrecode = UpdateNotrecodeNoDeps.pipe(
  Component.provide([
    LoadVersion.layer,
    LoadUptime.layer,
    LoadStatus.layer,
    FetchUpdates.layer,
    ApplyUpdate.layer,
    RestartServer.layer,
    KeepChanges.layer,
    DropChanges.layer,
    AskUpdate.layer.pipe(Layer.provide(PageDialog.layer)),
    AskDrop.layer.pipe(Layer.provide(PageDialog.layer)),
  ]),
)

export default { component: UpdateNotrecode, events: IslandEvents } satisfies IslandModule
