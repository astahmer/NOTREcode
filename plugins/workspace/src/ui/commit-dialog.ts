import { threadChanged } from '@notrecode/threads/latest-messages'
import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Popover } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { centredPanel } from '@notrecode/web-plugin/anchored-panel'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { switchControl } from '@notrecode/web-plugin/switch'
import { Effect, Schema, Stream } from 'effect'
import { workspacesForgeInspection, workspacesSnapshot, workspacesStatus } from '../contracts.ts'
import { threadPullRequestOpen } from '../pull-request-contracts.ts'
import { vcsBookmarkSet, vcsPush } from '../vcs-contracts.ts'

/**
 * The thread header's Commit and its dialog, after the Codex desktop app's "Commit your changes" (openai/codex issues
 * #11356 and #71645; the dialog as anomalyco/opencode issue #12348 shows it): the branch, what changed, the message
 * (blank keeps the description the change already has), and three next steps — Commit, Commit and push, Commit and
 * create PR — behind one Continue. Each step is an operation the person asked for by pressing Continue:
 * `workspaces.snapshot` describes the working copy and starts a new change, a jj bookmark is moved onto it
 * (`vcs.bookmark.set`) before `vcs.push` publishes it, and `thread.pullRequest.open` opens the pull request.
 *
 * The chip draws only while the thread's own workspace has something to commit, as the header's Land draws only while
 * something is left to land. Pinned: a phone keeps it in the header's one line, since the ⋯ menu that would hold it
 * closes as the dialog opens.
 */

const Stats = Schema.Struct({ files: Schema.Int, additions: Schema.Int, deletions: Schema.Int })

const Info = Schema.Struct({
  vcs: Schema.String,
  base: Schema.String,
  /** The branch the workspace publishes (the forge's single bookmark or git's branch); `null`: none to push. */
  branch: Schema.NullOr(Schema.String),
  /** The working copy's own description: what a blank message keeps. */
  description: Schema.String,
  /** What the working copy changed, when the VCS reports it per revision (jj); git's index has no such figure. */
  stats: Schema.NullOr(Stats),
  /** Nothing to commit. */
  clean: Schema.Boolean,
  /** GitHub is the remote of one repository: a pull request can be opened from here. */
  forge: Schema.Boolean,
  /** A workspace of several repositories: one Commit describes them all, but no single branch is pushed. */
  multi: Schema.Boolean,
})
export type Info = typeof Info.Type

export const Step = Schema.Literals(['commit', 'push', 'pr'])
export type Step = typeof Step.Type

export const Message = UiSchema.TaggedEnum({
  Refreshed: {},
  Loaded: { thread: Schema.String, info: Schema.NullOr(Info) },
  /** The header's Commit pressed: the dialog opens, or closes when open. */
  Toggled: {},
  Closed: {},
  Typed: { value: Schema.String },
  Picked: { step: Step },
  Continued: {},
  /** What the run did, in the words the dialog then shows. */
  Ran: { said: Schema.String, url: Schema.String },
  Failed: { message: Schema.String },
})

/** The thread's workspace and what Commit would take; `null` when the thread has none. */
export class Load extends Command.Service<Load>()('commit-dialog/Load', { args: {}, success: Message, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams).threadId ?? ''

      return () =>
        threadId === ''
          ? Effect.succeed(Message.Loaded({ thread: '', info: null }))
          : Effect.all([client.invoke(workspacesStatus, { thread: threadId }), client.invoke(workspacesForgeInspection, { thread: threadId })], {
              concurrency: 2,
            }).pipe(
              Effect.map(([status, forge]) => {
                const head = status.revisions[0]
                const jj = status.workspace.vcs === 'jj'
                return Message.Loaded({
                  thread: threadId,
                  info: {
                    vcs: status.workspace.vcs,
                    base: status.workspace.base,
                    branch: forge.branch,
                    description: jj ? (head?.description.trim() ?? '') : '',
                    stats: jj && head !== undefined && !head.empty ? (head.stats ?? null) : null,
                    clean: forge.clean,
                    forge: forge.supported && forge.owner !== null && forge.repo !== null,
                    multi: status.repos.length > 0,
                  },
                })
              }),
              Effect.orElseSucceed(() => Message.Loaded({ thread: threadId, info: null })),
            )
    }),
  )
}

const RunArgs = Schema.Struct({
  thread: Schema.String,
  message: Schema.String,
  step: Step,
  vcs: Schema.String,
  branch: Schema.NullOr(Schema.String),
})

/** The first line of a message: a pull request's title. */
const firstLine = (text: string) => text.split('\n')[0]?.trim() ?? ''

/** Continue: the commit, then the push and the pull request the person picked, each only after the one before it. */
export class Run extends Command.Service<Run>()('commit-dialog/Run', { args: RunArgs, success: Message }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread, message, step, vcs, branch }: typeof RunArgs.Type) =>
        Effect.gen(function* () {
          const committed = yield* client.invoke(workspacesSnapshot, { thread, message })
          const short = committed.changeId.slice(0, 8)
          if (step === 'commit' || branch === null) return Message.Ran({ said: `Committed ${short}.`, url: '' })
          // jj leaves a bookmark where it was: it follows the new revision before the push takes it.
          if (vcs === 'jj') yield* client.invoke(vcsBookmarkSet, { thread, name: branch, revision: committed.changeId })
          yield* client.invoke(vcsPush, { thread, bookmark: branch, confirm: true })
          if (step === 'push') return Message.Ran({ said: `Committed ${short} and pushed ${branch}.`, url: '' })
          const opened = yield* client.invoke(threadPullRequestOpen, { thread, title: firstLine(committed.description) || branch, confirm: true })

          return Message.Ran({ said: `Committed ${short}, pushed ${branch} and opened pull request #${opened.number}.`, url: opened.url })
        }).pipe(Effect.catch(error => Effect.succeed(Message.Failed({ message: describeError(error) }))))
    }),
  )
}

const Model = Schema.Struct({
  thread: Schema.String,
  info: Schema.NullOr(Info),
  loaded: Schema.Boolean,
  open: Schema.Boolean,
  message: Schema.String,
  step: Step,
  running: Schema.Boolean,
  said: Schema.String,
  url: Schema.String,
  error: Schema.String,
})
type Model = typeof Model.Type

const Def = Html.component({ name: 'CommitDialog', model: Model, message: Message, events: IslandEvents })

/** Why a next step cannot run here, in the words its row shows; `''` when it can. */
export const stepRefusal = (info: Info, step: Step): string => {
  if (step === 'commit') return ''
  if (info.multi) return 'A workspace of several repositories has no one branch to push.'
  if (info.branch === null) return 'No branch to push: set a bookmark on the change first.'
  if (step === 'pr' && !info.forge) return 'Pull requests open on a GitHub remote.'
  return ''
}

/** The message Continue commits: the one typed, else the description the change already has. */
export const messageOf = (model: Pick<Model, 'message' | 'info'>) => model.message.trim() || (model.info?.description ?? '')

const fresh = { open: false, message: '', step: 'commit', running: false, said: '', url: '', error: '' } as const

const stepRows: ReadonlyArray<{ readonly step: Step; readonly label: string; readonly icon: string }> = [
  { step: 'commit', label: 'Commit', icon: iconMasks.commit },
  { step: 'push', label: 'Commit and push', icon: iconMasks.arrowUp },
  { step: 'pr', label: 'Commit and create PR', icon: iconMasks.pullRequest },
]

const styles = {
  badgeIcon: css.class({ width: '18px', height: '18px', backgroundColor: 'currentColor' }),
  // Codex's rows: the label in the page's ink at medium weight, the value on the right.
  row: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 2, fontWeight: 'medium', color: 'fg' }),
  value: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75, minWidth: 0, fontWeight: 'normal', color: 'fg' }),
  count: css.class({ color: 'fg-muted' }),
  add: css.class({ color: 'success-ink', fontVariantNumeric: 'tabular-nums' }),
  del: css.class({ color: 'danger-ink', fontVariantNumeric: 'tabular-nums' }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 1, fontWeight: 'medium', color: 'fg' }),
  textarea: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '88px',
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'base',
    fontWeight: 'normal',
    resize: 'vertical',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-1px' },
    '&:disabled': { color: 'fg-muted' },
    phone: { fontSize: 'lg' },
  }),
  // One filled block with a rule between the rows, as Codex groups its next steps.
  steps: css.class({
    display: 'flex',
    flexDirection: 'column',
    margin: 0,
    padding: 0,
    listStyle: 'none',
    borderRadius: 'lg',
    backgroundColor: 'bg-muted',
    overflow: 'hidden',
    '& > li + li': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  step: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '36px',
    paddingInline: 1.5,
    borderWidth: 0,
    borderRadius: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'base',
    fontWeight: 'normal',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    '&:disabled': { color: 'fg-subtle', cursor: 'default', backgroundColor: 'transparent' },
    phone: { minHeight: 'tap' },
  }),
  stepIcon: css.class({ flex: 'none', width: '16px', height: '16px', backgroundColor: 'currentColor' }),
  check: css.class({ flex: 'none', marginLeft: 'auto', width: '14px', height: '14px', backgroundColor: 'currentColor' }),
  hint: css.class({ margin: 0, fontSize: 'xs', color: 'fg-subtle' }),
  // The kit's switch, its words after the track as Codex writes them, in the rows' type.
  toggle: css.class({ display: 'flex', '& > button': { fontSize: 'base', color: 'fg' } }),
  said: css.class({ margin: 0, fontSize: 'sm', color: 'fg' }),
  // Codex's one action: the page's ink as its fill, the card's full width.
  continue: css.class({
    minHeight: '36px',
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'fg',
    color: 'bg',
    font: 'inherit',
    fontSize: 'base',
    fontWeight: 'medium',
    cursor: 'pointer',
    _hover: { opacity: 0.9 },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    '&:disabled': { opacity: 0.6, cursor: 'default' },
    phone: { minHeight: 'tap' },
  }),
}

export const CommitDialogNoDeps = Def.make({
  init: $ => $.set({ thread: '', info: null, loaded: false, ...fresh }).run(Load.make()),
  // As the header's Land: re-read when an answer lands in the thread (a turn wrote files), never on a timer.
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
    Refreshed: $ => ($.model.running ? $ : $.run(Load.make())),
    Loaded: ($, { thread, info }) => $.evolve({ thread, info, loaded: true }),
    Toggled: $ => ($.model.open ? $.evolve({ ...fresh }) : $.evolve({ ...fresh, open: true })),
    // A run already sent finishes on the server either way; closing only stops showing it.
    Closed: $ => $.evolve({ ...fresh }).run(Load.make()),
    Typed: ($, { value }) => $.evolve({ message: value, error: '' }),
    Picked: ($, { step }) => {
      const info = $.model.info
      if (info === null || $.model.running || stepRefusal(info, step) !== '') return $
      return $.evolve({ step, error: '' })
    },
    Continued: $ => {
      const model: Model = $.model
      const info = model.info
      if (info === null || model.running || model.said !== '') return $
      const message = messageOf(model)
      if (message === '') return $.evolve({ error: 'Write a commit message: this change has no description yet.' })
      return $.evolve({ running: true, error: '' }).run(Run.make({ thread: model.thread, message, step: model.step, vcs: info.vcs, branch: info.branch }))
    },
    Ran: ($, { said, url }) => $.evolve({ running: false, said, url }),
    Failed: ($, { message }) => $.evolve({ running: false, error: message }).run(Load.make()),
  },
  view: (h, model) => {
    const info = model.info
    if (info === null || (info.clean && !model.open)) return h.span.attr('data-commit-chip', model.loaded ? 'none' : 'loading')
    const id = (name: string) => `commit-${model.thread}-${name}`
    const chip = h.button
      .attr('type', 'button')
      .attr('id', id('chip'))
      .attr('data-commit-chip', 'ready')
      .attr('aria-haspopup', 'dialog')
      .attr('aria-expanded', String(model.open))
      .attr('data-tip', "Commit this thread's changes")
      .attr('data-tip-side', 'bottom')
      .class(headerChip.outlined)
      .on('click', Message.Toggled())
      .children(h.span.class(classes(headerChip.icon, iconMasks.commit)).attr('aria-hidden', 'true'), h.span.class(headerChip.strong).children('Commit'))
    if (!model.open) return chip
    const placeholder = info.description === '' ? 'Describe what changed' : 'Leave blank to keep the change’s description'
    const stepRow = (row: (typeof stepRows)[number]) => {
      const refusal = stepRefusal(info, row.step)
      return h.li.key(row.step).children(
        h.button
          .attr('type', 'button')
          .attr('role', 'radio')
          .attr('aria-checked', String(model.step === row.step))
          .attr('data-commit-step', row.step)
          .attr('disabled', refusal !== '' || model.running || model.said !== '' ? '' : undefined)
          .attr('data-tip', refusal === '' ? undefined : refusal)
          .class(styles.step)
          .on('click', Message.Picked({ step: row.step }))
          .children(
            h.span.class(classes(styles.stepIcon, row.icon)).attr('aria-hidden', 'true'),
            h.span.class(truncate).children(row.label),
            model.step === row.step && h.span.class(classes(styles.check, iconMasks.check)).attr('aria-hidden', 'true'),
          ),
      )
    }
    const refusals = stepRows.map(row => stepRefusal(info, row.step)).filter(words => words !== '')
    return h.span.children(
      chip,
      Popover(h, {
        key: 'commit-popover',
        props: {
          open: true,
          id: id('popover'),
          anchor: id('chip'),
          side: 'bottom',
          align: 'end',
          sideOffset: 8,
          collisionPadding: 8,
          collisionAvoidance: { side: 'flip', align: 'shift', fallbackAxisSide: 'none' },
        },
        onEmit: { RequestedOpen: () => undefined, RequestedClose: () => Message.Closed(), Settled: () => undefined },
        view: popover =>
          h.div.attr('data-commit-dialog', '').children(
            popover.portal(h.dialog)?.children(
              popover.backdrop(h.div.class(centredPanel.layer)),
              popover.positioner(h.div.class(centredPanel.positioner)).children(
                popover
                  .popup(h.div.class(classes(centredPanel.popup, phoneTargets)))
                  .attr('aria-labelledby', id('title'))
                  .children(
                    h.div
                      .class(centredPanel.header)
                      .children(
                        h.span
                          .class(centredPanel.badge)
                          .attr('aria-hidden', 'true')
                          .children(h.span.class(classes(styles.badgeIcon, iconMasks.commit))),
                        h.button
                          .attr('type', 'button')
                          .attr('data-commit-close', '')
                          .attr('aria-label', 'Close')
                          .attr('data-tip', 'Close')
                          .class(buttonClasses.iconSm)
                          .on('click', Message.Closed())
                          .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
                      ),
                    h.h2.attr('id', id('title')).class(centredPanel.title).children('Commit your changes'),
                    h.div.class(centredPanel.body).children(
                      h.div.class(styles.row).children(
                        h.span.children('Branch'),
                        h.span
                          .class(styles.value)
                          .attr('data-commit-branch', '')
                          .children(h.span.class(classes(styles.stepIcon, iconMasks.branch)).attr('aria-hidden', 'true'), info.branch ?? info.base),
                      ),
                      h.div.class(styles.row).children(
                        h.span.children('Changes'),
                        info.stats === null
                          ? h.span
                              .class(styles.value)
                              .attr('data-commit-changes', '')
                              .children(info.clean ? 'None' : 'Uncommitted changes')
                          : h.span
                              .class(styles.value)
                              .attr('data-commit-changes', '')
                              .children(
                                h.span.class(styles.count).children(`${info.stats.files} ${info.stats.files === 1 ? 'file' : 'files'}`),
                                h.span.class(styles.add).children(`+${info.stats.additions}`),
                                h.span.class(styles.del).children(`-${info.stats.deletions}`),
                              ),
                      ),
                      // jj has no staging area and a git commit here takes every change: the switch says so, on and still.
                      h.div.class(styles.toggle).attr('data-tip', 'Every change in the workspace is committed').children(
                        switchControl(h, {
                          id: id('unstaged'),
                          label: 'Include unstaged',
                          checked: true,
                          disabled: true,
                          onToggle: Message.Refreshed(),
                          showLabel: true,
                          labelAfter: true,
                        }).attr('data-commit-unstaged', ''),
                      ),
                      h.label.class(styles.field).children(
                        'Commit message',
                        h.textarea
                          .attr('id', id('message'))
                          .attr('placeholder', placeholder)
                          .attr('data-commit-message', '')
                          .attr('autofocus', '')
                          .attr('disabled', model.running || model.said !== '' ? '' : undefined)
                          .class(styles.textarea)
                          .value(model.message)
                          .on('input', ({ value }) => Message.Typed({ value })),
                      ),
                      h.div.class(styles.field).children(
                        h.span.attr('id', id('steps')).children('Next steps'),
                        h.ul
                          .class(styles.steps)
                          .attr('role', 'radiogroup')
                          .attr('aria-labelledby', id('steps'))
                          .children(...stepRows.map(stepRow)),
                        refusals.length > 0 &&
                          h.p
                            .class(styles.hint)
                            .attr('data-commit-refusal', '')
                            .children(refusals[refusals.length - 1] ?? ''),
                      ),
                      model.said !== '' &&
                        h.p
                          .class(styles.said)
                          .attr('role', 'status')
                          .attr('data-commit-said', '')
                          .children(
                            model.said,
                            model.url === '' ? [] : [' ', h.a.attr('href', model.url).attr('target', '_blank').attr('rel', 'noreferrer').children('Open it')],
                          ),
                      model.error !== '' && h.p.attr('role', 'alert').attr('data-commit-error', '').class(inlineError).children(model.error),
                    ),
                    h.div.class(centredPanel.footer).children(
                      model.said === ''
                        ? h.button
                            .attr('type', 'button')
                            .attr('data-commit-continue', '')
                            .attr('disabled', model.running ? '' : undefined)
                            .class(styles.continue)
                            .on('click', Message.Continued())
                            .children(model.running ? 'Working…' : 'Continue')
                        : h.button
                            .attr('type', 'button')
                            .attr('data-commit-done', '')
                            .class(styles.continue)
                            .on('click', Message.Closed())
                            .children('Done'),
                    ),
                  ),
              ),
            ),
          ),
      }),
    )
  },
})

/** The header's Commit on Effect UI: its reads and writes take this instance's thread (`local`). */
export const CommitDialog = CommitDialogNoDeps.pipe(Component.provide([Load.layer, Run.layer], { local: true }))

export default { component: CommitDialog, events: IslandEvents } satisfies IslandModule
