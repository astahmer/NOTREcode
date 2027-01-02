import { threadChanged } from '@notrecode/threads/latest-messages'
import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { compactAge } from '@notrecode/web-plugin/compact-age'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Menu } from '@notrecode/web-plugin/menu'
import { Refusal } from '@notrecode/web-plugin/refusal'
import { Effect, Option, Schema, Stream } from 'effect'
import { folderCommit, folderPullRequest, folderPush, FolderStatus, folderStatus } from '../folder-vcs-contracts.ts'

/**
 * The git actions of a thread that works directly in its project folder, as one part every distribution places and
 * words its own way: the branch with how far it is ahead of and behind its upstream, the changed files and when git or
 * jj gave them (or `not known yet`), then Commit, Push and Create PR. Each write opens its confirmation first: Commit
 * shows the exact file list it will send with the message, Push names where the branch goes, Create PR asks for its
 * title. A refusal draws the operation's words and its one next step. A thread with its own workspace, or none, draws
 * nothing (the branch strip is that thread's).
 *
 * The behaviour is here; the words come from `workspace.folderActions.labels` and the place from `web.regions`
 * (`thread.composer.dock`), where it is hidden until a pack shows it. Every element carries a `data-part`, so a pack's
 * look restyles it (a split button, a plain row) without a copy of this code.
 */

const Known = Schema.Struct({ state: Schema.Literals(['known', 'unknown']), checkedAt: Schema.NullOr(Schema.Int), status: Schema.NullOr(FolderStatus) })
type Known = typeof Known.Type

const Labels = Schema.Struct({ commit: Schema.String, push: Schema.String, pullRequest: Schema.String })
type Labels = typeof Labels.Type

const defaultLabels: Labels = { commit: 'Commit', push: 'Push', pullRequest: 'Create PR' }

/** `bar`: the branch, its facts and one button per action; `split`: the next step's button and a menu of all three. */
const Look = Schema.Literals(['bar', 'split'])
type Look = typeof Look.Type

/** What `config.get` answers for `workspace.folderActions`: each label a pack left out keeps its own. */
const decodeLabels = Schema.decodeUnknownOption(
  Schema.Struct({
    settings: Schema.Array(
      Schema.Struct({
        value: Schema.Struct({
          labels: Schema.optionalKey(
            Schema.Struct({
              commit: Schema.optionalKey(Schema.String),
              push: Schema.optionalKey(Schema.String),
              pullRequest: Schema.optionalKey(Schema.String),
            }),
          ),
          look: Schema.optionalKey(Look),
        }),
      }),
    ),
  }),
)

const Pr = Schema.Struct({ number: Schema.Number, url: Schema.String })

const Step = Schema.Literals(['idle', 'commit', 'push', 'pull-request'])
type Step = typeof Step.Type

export const Message = UiSchema.TaggedEnum({
  Refreshed: {},
  /** `read` null: the thread has its own workspace, or none, so the part draws nothing. */
  Loaded: { thread: Schema.String, read: Schema.NullOr(Known), labels: Labels, look: Look, now: Schema.Int },
  Opened: { step: Step },
  /** The split look's menu opened or closed. */
  MenuToggled: { open: Schema.Boolean },
  TypedMessage: { message: Schema.String },
  TypedTitle: { title: Schema.String },
  Confirmed: {},
  Cancelled: {},
  /** `at`: when the write answered, so a status read older than it is asked again. */
  Done: { line: Schema.String, pr: Schema.NullOr(Pr), at: Schema.Int },
  Refused: { message: Schema.String, hint: Schema.String },
})

/** The operation's own refusal (`FolderRefused`): its words and the next step. */
const refusalOf = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String, hint: Schema.String }))

const refused = (error: unknown) =>
  Option.match(refusalOf(error), {
    onSome: ({ message, hint }) => Message.Refused({ message, hint }),
    onNone: () => Message.Refused({ message: describeError(error), hint: '' }),
  })

/** A first read answers `unknown` while git or jj has not answered yet: ask again this many times, a moment apart. */
const unknownRetries = 3

export class Load extends Command.Service<Load>()('workspace-folder-git/Load', { args: { wait: Schema.Boolean }, success: Message, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = (yield* IslandParams).threadId ?? ''

      const labels = client.invokeById('config.get', { thread, key: 'workspace.folderActions' }, { readOnly: true }).pipe(
        Effect.map(answer => {
          const value = Option.getOrUndefined(decodeLabels(answer))?.settings[0]?.value
          return { labels: { ...defaultLabels, ...value?.labels }, look: value?.look ?? ('bar' as const) }
        }),
        Effect.orElseSucceed(() => ({ labels: defaultLabels, look: 'bar' as const })),
      )
      const read = Effect.all(
        [
          // A thread with a workspace of its own is refused: nothing to draw.
          client.invoke(folderStatus, { thread }).pipe(
            Effect.map(({ state, checkedAt, status }): Known => ({ state, checkedAt, status })),
            Effect.orElseSucceed(() => null),
          ),
          labels,
        ],
        { concurrency: 2 },
      ).pipe(Effect.map(([known, words]) => Message.Loaded({ thread, read: known, ...words, now: WallClock.currentTimeMillis() })))

      return ({ wait }: { readonly wait: boolean }) =>
        thread === ''
          ? Effect.succeed(Message.Loaded({ thread, read: null, labels: defaultLabels, look: 'bar', now: 0 }))
          : wait
            ? Effect.andThen(Effect.sleep('1500 millis'), read)
            : read
    }),
  )
}

export class Commit extends Command.Service<Commit>()('workspace-folder-git/Commit', {
  args: { thread: Schema.String, message: Schema.String, files: Schema.Array(Schema.String) },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread, message, files }: { readonly thread: string; readonly message: string; readonly files: ReadonlyArray<string> }) =>
        client.invoke(folderCommit, { thread, message, files: [...files], confirm: true }).pipe(
          Effect.match({
            onSuccess: done =>
              Message.Done({
                line: `Committed ${FolderGit.files(done.files.length)}${done.branch === null ? '' : ` on ${done.branch}`}`,
                pr: null,
                at: WallClock.currentTimeMillis(),
              }),
            onFailure: refused,
          }),
        )
    }),
  )
}

export class Push extends Command.Service<Push>()('workspace-folder-git/Push', { args: { thread: Schema.String }, success: Message }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread }: { readonly thread: string }) =>
        client.invoke(folderPush, { thread, confirm: true }).pipe(
          Effect.match({
            onSuccess: done => Message.Done({ line: `Pushed ${done.branch} to ${done.upstream}`, pr: null, at: WallClock.currentTimeMillis() }),
            onFailure: refused,
          }),
        )
    }),
  )
}

export class OpenPullRequest extends Command.Service<OpenPullRequest>()('workspace-folder-git/OpenPullRequest', {
  args: { thread: Schema.String, title: Schema.String },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread, title }: { readonly thread: string; readonly title: string }) =>
        client.invoke(folderPullRequest, { thread, title, confirm: true }).pipe(
          Effect.match({
            onSuccess: pr =>
              Message.Done({ line: `Opened pull request #${String(pr.number)}`, pr: { number: pr.number, url: pr.url }, at: WallClock.currentTimeMillis() }),
            onFailure: refused,
          }),
        )
    }),
  )
}

/** Which writes the status allows now; the server refuses the rest anyway, with its next step. */
export class FolderGit {
  static files = (count: number) => `${String(count)} file${count === 1 ? '' : 's'}`

  static actions = (status: FolderStatus) => {
    const writable = status.state === 'clean' || status.state === 'changes'
    const branch = status.branch !== null
    return {
      commit: status.state === 'changes',
      push: writable && branch && (status.upstream === null || status.ahead > 0),
      pullRequest: writable && branch && status.upstream !== null && status.ahead === 0,
    }
  }

  /** What the status's hint is about, in a sentence: a conflict, a half-done git operation, or a branch that cannot be pushed. */
  static blocked = (status: FolderStatus) =>
    status.busy !== null
      ? `A ${status.busy} is half done in this folder.`
      : status.state === 'conflicts'
        ? 'This folder has conflicts.'
        : 'The branch cannot be pushed as it is.'

  /** The split look's button: the next step the status allows (Commit, then Push, then Create PR), or none. */
  static quick = (status: FolderStatus): Exclude<Step, 'idle'> | null => {
    const allowed = FolderGit.actions(status)
    if (allowed.commit) return 'commit'
    if (allowed.push) return 'push'
    return allowed.pullRequest ? 'pull-request' : null
  }

  /** Where a push sends the branch: its upstream, or `origin` under the same name on its first push. */
  static pushTarget = (status: FolderStatus) => status.upstream ?? `origin/${status.branch ?? ''}`
}

const changeLetter = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R', untracked: 'U', conflicted: 'C' } as const

/** What the split group's two halves share: one quiet 32 px button each, t3code's git actions group. */
const splitHalf = {
  display: 'flex',
  alignItems: 'center',
  height: '32px',
  boxSizing: 'border-box',
  border: 0,
  borderRadius: 'md',
  backgroundColor: 'transparent',
  cursor: 'pointer',
  _hover: { backgroundColor: 'bg-hover' },
  _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
} as const

const styles = {
  part: css.class({ display: 'flex', flexDirection: 'column', gap: 1, marginBottom: 1, minWidth: 0 }),
  // A quiet filled bar the composer's width, like the branch strip a thread with a workspace has.
  bar: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    minHeight: '32px',
    paddingInline: 1.5,
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg-muted',
    fontSize: 'sm',
    phone: { minHeight: 'tap', flexWrap: 'wrap' },
  }),
  branch: css.class({ color: 'fg', minWidth: 0 }),
  facts: css.class({ flex: 'none', fontVariantNumeric: 'tabular-nums' }),
  actions: css.class({ marginLeft: 'auto', flex: 'none', display: 'inline-flex', alignItems: 'center', gap: 0.5 }),
  confirm: css.class({ display: 'flex', flexDirection: 'column', gap: 1, padding: 1.5, borderRadius: 'md', backgroundColor: 'bg-raised', fontSize: 'sm' }),
  files: css.class({ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 0.25, maxHeight: '160px', overflowY: 'auto' }),
  file: css.class({ display: 'flex', gap: 1, minWidth: 0, fontFamily: 'mono', fontSize: 'xs' }),
  letter: css.class({ flex: 'none', width: '14px', color: 'fg-muted' }),
  input: css.class({
    paddingBlock: 0.75,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'md',
  }),
  row: css.class({ display: 'flex', gap: 1, justifyContent: 'flex-end', flexWrap: 'wrap' }),
  note: css.class({ margin: 0, color: 'fg-muted' }),
  done: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  link: css.class({ color: 'fg', textUnderlineOffset: '2px' }),
  // The split look: t3code's details-card split button, 32 px tall in 13 px medium words, a hairline that shows on hover.
  split: css.class({
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    width: '100%',
    boxSizing: 'border-box',
    minWidth: 0,
    borderRadius: 'md',
    fontWeight: 'medium',
    $raw: { fontSize: '13px', lineHeight: '19.5px' },
    hoverable: { '&:hover [data-part="folder-split-separator"]': { backgroundColor: 'border' } },
  }),
  splitPrimary: css.class(splitHalf, {
    justifyContent: 'start',
    flex: '1',
    minWidth: 0,
    $raw: { gap: '10px', paddingInline: '11px' },
    borderTopRightRadius: 0,
    borderBottomRightRadius: 0,
    color: 'fg',
    font: 'inherit',
    textAlign: 'left',
    '&:disabled': { color: 'fg-muted', cursor: 'default', backgroundColor: 'transparent' },
    phone: { height: 'tap' },
  }),
  splitSecondary: css.class(splitHalf, {
    justifyContent: 'center',
    flex: 'none',
    width: '32px',
    padding: 0,
    borderTopLeftRadius: 0,
    borderBottomLeftRadius: 0,
    color: 'fg-muted',
    '&[aria-expanded="true"]': { backgroundColor: 'bg-hover' },
    '&:disabled': { cursor: 'default', backgroundColor: 'transparent' },
    phone: { width: 'tap', height: 'tap' },
  }),
  splitSeparator: css.class({ flex: 'none', width: '1px', height: '16px', backgroundColor: 'transparent' }),
  splitIcon: css.class({ flex: 'none', width: '16px', height: '16px', color: 'fg-muted' }),
  splitLabel: css.class({ flex: '1', minWidth: 0 }),
  // The menu the chevron opens: as wide as the group, under it, each row the same 32 px as the card's.
  menuPositioner: css.class({
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    overflow: 'visible',
    outline: 'none',
    '&:not([style*="--anchor-width"])': { opacity: 0, pointerEvents: 'none' },
  }),
  menu: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: '180px',
    padding: 0.5,
    boxSizing: 'border-box',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
  }),
  menuItem: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'start',
    height: '32px',
    boxSizing: 'border-box',
    $raw: { gap: '10px', paddingInline: '9px' },
    borderRadius: 'sm',
    color: 'fg',
    cursor: 'pointer',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    '&[data-disabled]': { color: 'fg-muted', cursor: 'default' },
    phone: { height: 'tap' },
  }),
}

const Model = Schema.Struct({
  thread: Schema.String,
  loaded: Schema.Boolean,
  read: Schema.NullOr(Known),
  labels: Labels,
  look: Look,
  /** The split look's menu is open. */
  menu: Schema.Boolean,
  now: Schema.Int,
  retries: Schema.Int,
  /** When the last write answered (epoch milliseconds, 0 before any): a read checked before it is stale. */
  wrote: Schema.Int,
  step: Step,
  message: Schema.String,
  title: Schema.String,
  /** The list Commit showed the person: exactly what it sends, never a later read. */
  shown: Schema.Array(Schema.String),
  busy: Schema.Boolean,
  refusal: Schema.NullOr(Schema.Struct({ message: Schema.String, hint: Schema.String })),
  done: Schema.NullOr(Schema.Struct({ line: Schema.String, pr: Schema.NullOr(Pr) })),
})
type Model = typeof Model.Type

const Def = Html.component({ name: 'FolderGit', model: Model, message: Message, events: IslandEvents })
type H = Parameters<Parameters<typeof Def.make>[0]['view']>[0]

const button = (h: H, part: string, label: string, message: typeof Message.Type, primary = false, disabled = false) =>
  h.button
    .attr('type', 'button')
    .attr('data-part', part)
    .attr('disabled', disabled ? '' : undefined)
    .class(primary ? buttonClasses.primarySm : buttonClasses.ghostSm)
    .on('click', message)
    .children(label)

/** A step's button: it unfolds the confirmation under the bar, which also gives the composer's dock its taller room. */
const opener = (h: H, model: Model, part: string, label: string, step: Step) =>
  button(h, part, label, Message.Opened({ step }), false, model.step !== 'idle' || model.busy).attr('aria-expanded', model.step === step ? 'true' : 'false')

const confirmView = (h: H, model: Model, status: FolderStatus) => {
  const cancel = button(h, 'folder-cancel', 'Cancel', Message.Cancelled(), false, model.busy)
  if (model.step === 'commit') {
    const changed = new Map(status.files.map(file => [file.path, file.change] as const))
    return h.div
      .attr('data-part', 'folder-confirm')
      .attr('data-step', 'commit')
      .class(styles.confirm)
      .children(
        h.ul
          .attr('data-part', 'folder-files')
          .attr('aria-label', 'Files this commit takes')
          .class(styles.files)
          .children(
            ...model.shown.map(path =>
              h.li
                .class(styles.file)
                .children(h.span.class(styles.letter).children(changeLetter[changed.get(path) ?? 'modified']), h.span.class(truncate).children(path)),
            ),
          ),
        h.input
          .attr('type', 'text')
          .attr('data-part', 'folder-message')
          .attr('aria-label', 'Commit message')
          .attr('placeholder', 'What this commit does')
          .class(styles.input)
          .value(model.message)
          .on('input', ({ value }) => Message.TypedMessage({ message: value })),
        h.div
          .class(styles.row)
          .children(
            cancel,
            button(
              h,
              'folder-confirm-commit',
              `${model.labels.commit} ${FolderGit.files(model.shown.length)}`,
              Message.Confirmed(),
              true,
              model.busy || model.message.trim() === '',
            ),
          ),
      )
  }
  if (model.step === 'push') {
    return h.div
      .attr('data-part', 'folder-confirm')
      .attr('data-step', 'push')
      .class(styles.confirm)
      .children(
        h.p
          .class(styles.note)
          .children(`${status.branch ?? ''} goes to ${FolderGit.pushTarget(status)}: everyone with access to the remote sees it. Never forced.`),
        h.div.class(styles.row).children(cancel, button(h, 'folder-confirm-push', model.labels.push, Message.Confirmed(), true, model.busy)),
      )
  }
  return h.div
    .attr('data-part', 'folder-confirm')
    .attr('data-step', 'pull-request')
    .class(styles.confirm)
    .children(
      h.input
        .attr('type', 'text')
        .attr('data-part', 'folder-title')
        .attr('aria-label', 'Pull request title')
        .attr('placeholder', 'What this change does')
        .class(styles.input)
        .value(model.title)
        .on('input', ({ value }) => Message.TypedTitle({ title: value })),
      h.p.class(styles.note).children('Everyone with repository access sees the pull request; it cannot be undone from here.'),
      h.div
        .class(styles.row)
        .children(
          cancel,
          button(h, 'folder-confirm-pull-request', model.labels.pullRequest, Message.Confirmed(), true, model.busy || model.title.trim() === ''),
        ),
    )
}

const steps = ['commit', 'push', 'pull-request'] as const

/** The menu button's id, which the kit menu anchors to: one per thread, so two threads' bars never share it. */
const menuId = (thread: string) => `folder-menu-${thread.replace(/[^A-Za-z0-9_-]/g, '-')}`

const stepIcon = { commit: iconMasks.commit, push: iconMasks.arrowUp, 'pull-request': iconMasks.pullRequest } as const

/**
 * The split look, after t3code's git actions in its thread details card: one button for the next step (its glyph and
 * word), a hairline, and a chevron that opens the menu of all three steps, each disabled when the status does not allow
 * it. Every step still opens its confirmation under the group.
 */
const splitView = (h: H, model: Model, status: FolderStatus | null) => {
  const allowed = status === null ? { commit: false, push: false, pullRequest: false } : FolderGit.actions(status)
  const quick = status === null ? null : FolderGit.quick(status)
  const shown: Exclude<Step, 'idle'> = quick ?? 'commit'
  const label = { commit: model.labels.commit, push: model.labels.push, 'pull-request': model.labels.pullRequest }
  const can = { commit: allowed.commit, push: allowed.push, 'pull-request': allowed.pullRequest }
  const locked = model.step !== 'idle' || model.busy
  const glyph = (step: Exclude<Step, 'idle'>) => h.span.class(classes(stepIcon[step], styles.splitIcon)).attr('aria-hidden', 'true')
  return h.div
    .attr('data-part', 'folder-split')
    .attr('role', 'group')
    .attr('aria-label', 'Git actions')
    .class(styles.split)
    .children(
      h.button
        .attr('type', 'button')
        .attr('data-part', 'folder-split-primary')
        .attr('data-step', shown)
        .attr('disabled', quick === null || locked ? '' : undefined)
        .attr('aria-expanded', model.step === shown ? 'true' : 'false')
        .class(styles.splitPrimary)
        .on('click', Message.Opened({ step: shown }))
        .children(glyph(shown), h.span.class(classes(styles.splitLabel, truncate)).children(label[shown])),
      h.span.attr('aria-hidden', 'true').attr('data-part', 'folder-split-separator').class(styles.splitSeparator),
      h.button
        .attr('type', 'button')
        .attr('id', menuId(model.thread))
        .attr('data-part', 'folder-menu-button')
        .attr('aria-label', 'Git action options')
        .attr('aria-haspopup', 'menu')
        .attr('aria-expanded', model.menu ? 'true' : 'false')
        .attr('disabled', status === null || locked ? '' : undefined)
        .class(styles.splitSecondary)
        .on('click', Message.MenuToggled({ open: !model.menu }))
        .children(h.span.class(classes(iconMasks.chevronDown, styles.splitIcon)).attr('aria-hidden', 'true')),
      model.menu &&
        Menu(h, {
          key: 'folder-menu',
          props: {
            open: true,
            id: `${menuId(model.thread)}-menu`,
            triggerId: menuId(model.thread),
            anchor: menuId(model.thread),
            items: steps.map(step => ({ value: step, label: label[step], disabled: !can[step] })),
            side: 'bottom',
            align: 'end',
          },
          onEmit: {
            Picked: ({ value }) => {
              const step = steps.find(candidate => candidate === value)
              return step === undefined ? undefined : Message.Opened({ step })
            },
            Highlighted: () => undefined,
            RequestedQuery: () => undefined,
            Settled: () => undefined,
            RequestedOpen: () => undefined,
            RequestedClose: () => Message.MenuToggled({ open: false }),
          },
          view: menu =>
            menu.positioner(h.div.class(styles.menuPositioner)).children(
              menu
                .popup(h.div.class(styles.menu))
                .attr('data-part', 'folder-menu')
                .attr('aria-label', 'Git actions')
                .children(
                  ...steps.map(step =>
                    menu
                      .item({ element: h.div, value: step })
                      .attr('data-part', 'folder-menu-item')
                      .attr('data-step', step)
                      .class(styles.menuItem)
                      .children(glyph(step), h.span.class(classes(styles.splitLabel, truncate)).children(label[step])),
                  ),
                ),
            ),
        }),
    )
}

const factsOf = (read: Known, now: number) => {
  const status = read.status
  if (read.state === 'unknown' || status === null) return 'not known yet'
  const files = status.files.length === 0 ? 'no changes' : FolderGit.files(status.files.length)
  const upstream = status.upstream === null ? '' : ` ↑${String(status.ahead)} ↓${String(status.behind)}`
  const age = compactAge(read.checkedAt, now)
  return `${files}${upstream}${age === '' ? '' : ` · ${age}`}`
}

export const FolderGitNoDeps = Def.make({
  init: $ =>
    $.set({
      thread: '',
      loaded: false,
      read: null,
      labels: defaultLabels,
      look: 'bar',
      menu: false,
      now: 0,
      retries: 0,
      wrote: 0,
      step: 'idle',
      message: '',
      title: '',
      shown: [],
      busy: false,
      refusal: null,
      done: null,
    }).run(Load.make({ wait: false })),
  // Read again when an answer lands in the thread (a turn wrote it), never on a timer, as the branch strip does.
  subscriptions: ({ model }) =>
    model.thread === ''
      ? [false]
      : [
          Subscription.make('answers', model.thread, (threadId: string) =>
            threadChanged({ thread: threadId, changes: event => event._tag === 'Delta' && event.message.author.kind !== 'human' }).pipe(
              Stream.map(() => Message.Refreshed()),
              Stream.catchCause(() => Stream.empty),
            ),
          ),
        ],
  update: {
    Refreshed: $ => $.evolve({ retries: 0 }).run(Load.make({ wait: false })),
    Loaded: ($, { thread, read, labels, look, now }) => {
      const next = $.evolve({ thread, read, labels, look, now, loaded: true })
      // Not known yet, or a read git or jj gave before the last write answered (it was already under way): ask again.
      const stale = read !== null && read.state === 'known' && (read.checkedAt ?? 0) < $.model.wrote
      if ((read?.state !== 'unknown' && !stale) || $.model.retries >= unknownRetries) return next
      return next.evolve({ retries: $.model.retries + 1 }).run(Load.make({ wait: true }))
    },
    Opened: ($, { step }) => {
      const status = $.model.read?.status ?? null
      if (status === null || $.model.busy) return $.evolve({ menu: false })
      const opened = $.evolve({ step, menu: false, refusal: null, done: null })
      if (step === 'commit') return opened.evolve({ shown: status.files.map(file => file.path) })
      if (step === 'pull-request' && $.model.title === '') return opened.evolve({ title: status.branch ?? '' })
      return opened
    },
    MenuToggled: ($, { open }) => $.evolve({ menu: open && $.model.step === 'idle' && !$.model.busy }),
    TypedMessage: ($, { message }) => $.evolve({ message }),
    TypedTitle: ($, { title }) => $.evolve({ title }),
    Cancelled: $ => ($.model.busy ? $ : $.evolve({ step: 'idle' })),
    Confirmed: $ => {
      const { thread, step, busy, message, title, shown } = $.model
      if (busy || step === 'idle') return $
      const sending = $.evolve({ busy: true, refusal: null })
      if (step === 'commit') return sending.run(Commit.make({ thread, message: message.trim(), files: shown }))
      if (step === 'push') return sending.run(Push.make({ thread }))
      return sending.run(OpenPullRequest.make({ thread, title: title.trim() }))
    },
    Done: ($, { at, ...done }) =>
      $.evolve({ busy: false, step: 'idle', done, wrote: at, message: $.model.step === 'commit' ? '' : $.model.message, shown: [], retries: 0 }).run(
        Load.make({ wait: false }),
      ),
    // The confirmation stays open with the refusal under it: the person reads the next step, then cancels or tries again.
    Refused: ($, refusal) => $.evolve({ busy: false, refusal }).run(Load.make({ wait: false })),
  },
  view: (h, model) => {
    const read = model.read
    if (read === null) return h.span.attr('data-folder-git', model.loaded ? 'none' : 'loading').attr('hidden', '')
    const status = read.status
    const allowed = status === null ? { commit: false, push: false, pullRequest: false } : FolderGit.actions(status)
    return h.div
      .attr('data-folder-git', read.state)
      .attr('data-look', model.look)
      .class(styles.part)
      .children(
        model.look === 'split'
          ? splitView(h, model, status)
          : h.div
              .attr('data-part', 'folder-bar')
              .class(styles.bar)
              .children(
                h.span
                  .class(classes(styles.branch, truncate))
                  .attr('data-part', 'folder-branch')
                  .children(status?.branch ?? 'no branch'),
                h.span.class(styles.facts).attr('data-part', 'folder-facts').children(factsOf(read, model.now)),
                h.span
                  .class(styles.actions)
                  .children(
                    allowed.commit && opener(h, model, 'folder-commit', model.labels.commit, 'commit'),
                    allowed.push && opener(h, model, 'folder-push', model.labels.push, 'push'),
                    allowed.pullRequest && opener(h, model, 'folder-pull-request', model.labels.pullRequest, 'pull-request'),
                  ),
              ),
        status !== null &&
          status.hint !== null &&
          model.refusal === null &&
          Refusal.view(h, { message: FolderGit.blocked(status), hint: status.hint, quiet: true }),
        status !== null && model.step !== 'idle' && confirmView(h, model, status),
        model.refusal !== null && Refusal.view(h, model.refusal),
        model.done !== null &&
          h.p
            .attr('data-part', 'folder-done')
            .attr('role', 'status')
            .class(styles.done)
            .children(
              model.done.line,
              model.done.pr !== null &&
                h.a.attr('href', model.done.pr.url).attr('target', '_blank').attr('rel', 'noopener noreferrer').class(styles.link).children(` · open`),
            ),
      )
  },
})

export const FolderGitPart = FolderGitNoDeps.pipe(Component.provide([Load.layer, Commit.layer, Push.layer, OpenPullRequest.layer], { local: true }))

export default { component: FolderGitPart, events: IslandEvents } satisfies IslandModule
