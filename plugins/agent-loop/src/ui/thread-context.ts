import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button, Popover } from '@effect/ui-kit'
import { agentEvents, isAgentProgress } from '../contracts.ts'
import { agentContext } from '../context-contracts.ts'
import { agentMode, agentPlanApprove } from '../mode-contracts.ts'
import { Effect, Schema, Stream } from 'effect'
import { OnlyReads } from '@notrecode/runtime-contracts/only-reads'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { switchSmallTrack } from '@notrecode/web-plugin/switch'
import { KernelClient } from '@notrecode/web-plugin/client'
import { changeSignals } from '@notrecode/web-plugin/change-signals'
import { pageSettings } from '@notrecode/web-plugin/page-settings'
import { makePanelChannels } from '@notrecode/web-plugin/panel-channel'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { threadStarts } from '@notrecode/web-plugin/thread-starts'
import { composerRequest, composerRequests } from '@notrecode/web-plugin/composer-requests'
import { headerId, ThreadHeaderFacts, threadHeaderChannels } from '@notrecode/web-plugin/thread-header-channels'

/**
 * The thread's context as an Effect UI component (`agent.context`, `agent.mode`, `agent.plan.approve`), drawn twice per
 * tab in the composer's control row: `meter` is the context ring beside Send and its popover (DSH's composer meter: the
 * share used, the window, where the tokens go, when compaction runs); `plus` is DSH's `+` at the row's start, which opens
 * the composer's menu of commands and skills (`mention-composer.ts`); `plan` is drawn only while the thread plans: the Plan
 * chip that leaves it, and Approve. The meter reads the context when the thread opens and after every finished turn; each read reaches the
 * plan part through the thread's report channel, so a tab reads once.
 */

const Section = Schema.Struct({ section: Schema.String, tokens: Schema.Number, percent: Schema.Number, prefix: Schema.Boolean })

const Report = Schema.Struct({
  /** The highest message seq the prompt includes: of two answers that cross, the higher one is the newer. */
  through: Schema.Number,
  mode: Schema.Literals(['build', 'plan']),
  used: Schema.Number,
  size: Schema.Number,
  percent: Schema.Number,
  compactAt: Schema.Number,
  prefixTokens: Schema.Number,
  cache: Schema.NullOr(Schema.Struct({ calls: Schema.Number, hitPercent: Schema.Number })),
  /** A missing or unreadable thread setting hides only the auto-retry switch. */
  quotaResume: Schema.NullOr(Schema.Boolean),
  sections: Schema.Array(Section),
  compaction: Schema.Struct({
    wouldRun: Schema.Boolean,
    pruneResults: Schema.Number,
    pruneTokens: Schema.Number,
    summarizeMessages: Schema.Number,
    summarizeTokens: Schema.Number,
  }),
})
type Report = typeof Report.Type

/** The newest report of each thread, by thread id: what one part read, the other draws. */
const contextReports = makePanelChannels<Report | null>({ empty: null, same: (left, right) => left === right })

const Part = Schema.Literals(['meter', 'plan', 'plus', 'quota'])

/** The setting behind the row's auto-retry chip (`agent-runtimes.quotaResume`, thread-scoped). */
const quotaResumeKey = 'agent-runtimes.quotaResume'

const ThreadContextProps = Schema.Struct({
  /** The layout's panel id: the channel the thread panel publishes this tab's header facts on. */
  panel: Schema.String,
  part: Part,
})

const ThreadContextMessage = UiSchema.TaggedEnum({
  Received: { facts: ThreadHeaderFacts },
  Refresh: {},
  Loaded: { threadId: Schema.String, report: Report },
  Failed: { message: Schema.String },
  Toggled: {},
  Closed: {},
  SwitchedMode: { mode: Schema.Literals(['build', 'plan']) },
  /** The auto-retry chip was pressed: this thread's `agent-runtimes.quotaResume` flips. */
  ToggledQuotaResume: {},
  ApprovedPlan: {},
  Approved: { runId: Schema.NullOr(Schema.String) },
  /** DSH's `+`: the composer's menu of commands opens. */
  PressedPlus: {},
  Opened: {},
})
type ThreadContextMessage = typeof ThreadContextMessage.Type

/** What plan mode tells the panel: approving the plan started the build turn, which the header follows. */
const ThreadContextEvents = UiSchema.TaggedEnum({ StartedRun: { runId: Schema.String } })

const ThreadContextModel = Schema.Struct({
  facts: ThreadHeaderFacts,
  open: Schema.Boolean,
  report: Schema.NullOr(Report),
  busy: Schema.Boolean,
  error: Schema.String,
})
type ThreadContextModel = typeof ThreadContextModel.Type

const failed = (error: unknown) => Effect.succeed(ThreadContextMessage.Failed({ message: describeError(error) }))

const load = (client: KernelClient['Service'], threadId: string) =>
  Effect.all(
    {
      context: client.invoke(agentContext, { threadId, summary: true }),
      quotaResume: pageSettings
        .of()
        .thread({ key: quotaResumeKey, thread: threadId })
        .pipe(
          Effect.provideService(KernelClient, client),
          Effect.map(value => (typeof value === 'boolean' ? value : null)),
          Effect.catch(() => Effect.succeed(null)),
        ),
    },
    { concurrency: 'unbounded' },
  ).pipe(
    Effect.map(({ context, quotaResume }): Report => ({
      quotaResume,
      through: context.through,
      mode: context.mode,
      used: context.window.used,
      size: context.window.size,
      percent: context.window.percent,
      compactAt: context.window.compactAt,
      prefixTokens: context.prefix.tokens,
      cache: context.cache === null ? null : { calls: context.cache.calls, hitPercent: context.cache.hitPercent },
      sections: context.breakdown.map(part => ({ section: part.section, tokens: part.tokens, percent: part.percent, prefix: part.prefix })),
      compaction: {
        wouldRun: context.compaction.wouldRun,
        pruneResults: context.compaction.prune.results,
        pruneTokens: context.compaction.prune.tokens,
        summarizeMessages: context.compaction.summarize.messages,
        summarizeTokens: context.compaction.summarize.tokens,
      },
    })),
    Effect.tap(report => Effect.sync(() => contextReports.of(threadId).publish(report))),
    Effect.map(report => ThreadContextMessage.Loaded({ threadId, report })),
    Effect.catch(failed),
  )

class LoadContext extends Command.Service<LoadContext>()('thread-context/LoadContext', {
  args: { threadId: Schema.String },
  success: ThreadContextMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }) => load(client, threadId)
    }),
  )
}

class SetAgentMode extends Command.Service<SetAgentMode>()('thread-context/SetAgentMode', {
  args: { threadId: Schema.String, mode: Schema.Literals(['build', 'plan']) },
  success: ThreadContextMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, mode }) => client.invoke(agentMode, { threadId, mode }).pipe(Effect.andThen(load(client, threadId)), Effect.catch(failed))
    }),
  )
}

class ApprovePlan extends Command.Service<ApprovePlan>()('thread-context/ApprovePlan', {
  args: { threadId: Schema.String },
  success: ThreadContextMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }) =>
        client.invoke(agentPlanApprove, { threadId }).pipe(
          Effect.map(approved => ThreadContextMessage.Approved({ runId: approved.runId })),
          Effect.catch(failed),
        )
    }),
  )
}

/** The `+`'s request: the composer menu named `menuId` opens (`composer-requests.ts`). */
class OpenCommands extends Command.Service<OpenCommands>()('thread-context/OpenCommands', { args: { menuId: Schema.String }, success: ThreadContextMessage }) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ menuId }) => Effect.sync(() => (composerRequest({ _tag: 'OpenCommands', menuId }), ThreadContextMessage.Opened()))),
  )
}

/**
 * Writes this thread's auto-retry choice (`agent-runtimes.quotaResume`, the thread layer over the project's or the
 * installation's) and reads the context again, so the chip and the meter of every part agree.
 */
class SetQuotaResume extends Command.Service<SetQuotaResume>()('thread-context/SetQuotaResume', {
  args: { threadId: Schema.String, enabled: Schema.Boolean },
  success: ThreadContextMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, enabled }) =>
        pageSettings
          .of()
          .setThread({ key: quotaResumeKey, thread: threadId, value: enabled })
          .pipe(Effect.provideService(KernelClient, client), Effect.andThen(load(client, threadId)), Effect.catch(failed))
    }),
  )
}

/** This thread's mode was switched, by `/plan` from the composer's menu or anywhere else (the CLI, another tab): the chip reads the context again. */
const modeChanges = (threadId: string) =>
  Stream.merge(
    composerRequests.pipe(
      Stream.filter(request => request._tag === 'Ran' && request.threadId === threadId && request.operation === 'agent.mode'),
      Stream.map(() => ThreadContextMessage.Refresh()),
    ),
    changeSignals({ watch: [], settings: key => key === OnlyReads.planKey }).pipe(Stream.map(() => ThreadContextMessage.Refresh())),
  )

const finishedTurns = (threadId: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.map(threadStarts.reading(threadId), options => client.stream(agentEvents, { threadId }, options)))).pipe(
    Stream.filter(delivery => isAgentProgress(delivery) && delivery.event._tag === 'TurnFinished'),
    Stream.map(() => ThreadContextMessage.Refresh()),
    Stream.catch(() => Stream.empty),
  )

const reportsOf = (threadId: string) =>
  contextReports.of(threadId).changes.pipe(
    Stream.filter(report => report !== null),
    Stream.map(report => ThreadContextMessage.Loaded({ threadId, report })),
  )

const levelOf = (percent: number, compactAt: number, size: number) =>
  percent >= (compactAt / size) * 100 ? 'full' : percent >= (compactAt / size) * 60 ? 'high' : 'low'

const tokens = (count: number) =>
  count < 1_000
    ? String(count)
    : count < 1_000_000
      ? `${(count / 1_000).toFixed(count < 10_000 ? 1 : 0)}K`
      : `${(count / 1_000_000).toFixed(count < 10_000_000 ? 1 : 0).replace(/\.0$/u, '')}M`

const compactionLine = (report: Report) => {
  const share = report.size === 0 ? 0 : Math.round((report.compactAt / report.size) * 100)
  const parts = [
    ...(report.compaction.pruneResults > 0 ? [`prune ${report.compaction.pruneResults} old tool results (~${tokens(report.compaction.pruneTokens)})`] : []),
    ...(report.compaction.summarizeMessages > 0
      ? [`summarize ${report.compaction.summarizeMessages} messages (~${tokens(report.compaction.summarizeTokens)})`]
      : []),
  ]
  const when = `Automatic compaction at ~${tokens(report.compactAt)} of ${tokens(report.size)} (${share}%)`
  return parts.length === 0 ? `${when}; nothing to drop yet.` : `${when}: would ${parts.join(', then ')}.`
}

// DSH's ring beside Send: a 14 px ring filled to the share of the window in a square, quiet button.
const meterButton = css.class({
  display: 'inline-flex',
  flex: 'none',
  alignItems: 'center',
  justifyContent: 'center',
  width: '32px',
  height: '32px',
  padding: 0,
  borderWidth: 0,
  borderRadius: 'md',
  backgroundColor: 'transparent',
  color: 'fg-muted',
  cursor: 'pointer',
  _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  '&[aria-expanded="true"]': { backgroundColor: 'bg-active', color: 'fg' },
  phone: { width: 'tap', height: 'tap' },
})

/** The share of the window as a ring: a conic fill to `--context-fill`, hollowed by a radial mask. */
const ringBase = {
  flex: 'none',
  width: '16px',
  height: '16px',
  borderRadius: 'round',
  maskImage: 'radial-gradient(circle, transparent 5px, black 5.5px)',
} as const

const rings = {
  low: css.class(ringBase, { backgroundImage: 'conic-gradient(var(--notre-color-fg-muted) var(--context-fill), var(--notre-color-border-strong) 0)' }),
  high: css.class(ringBase, { backgroundImage: 'conic-gradient(var(--notre-color-warning) var(--context-fill), var(--notre-color-border-strong) 0)' }),
  full: css.class(ringBase, { backgroundImage: 'conic-gradient(var(--notre-color-danger) var(--context-fill), var(--notre-color-border-strong) 0)' }),
}

/** The popover's three groups, in DSH's words: what the agent is told, what it can call, what was said. */
const groups: ReadonlyArray<{ readonly id: 'system' | 'tools' | 'messages'; readonly label: string; readonly sections: ReadonlyArray<string> }> = [
  { id: 'system', label: 'System prompt', sections: ['system', 'instructions', 'memory', 'mode'] },
  { id: 'tools', label: 'Tool definitions', sections: ['tools'] },
  { id: 'messages', label: 'Messages', sections: ['threads', 'history', 'attachments'] },
]

const swatchBase = { flex: 'none', width: '10px', height: '10px', borderRadius: 'xs' } as const

const swatches = {
  system: css.class(swatchBase, { backgroundColor: 'fg-subtle' }),
  tools: css.class(swatchBase, { backgroundColor: 'fg-muted' }),
  messages: css.class(swatchBase, { backgroundColor: 'accent' }),
}

const styles = {
  part: css.class({ display: 'contents' }),
  // `web.composerStart`: one glyph shows, the plus unless the page wears the paperclip.
  startPlus: css.class({ '[data-composer-start="clip"] &': { display: 'none' } }),
  startClip: css.class({ display: 'none', '[data-composer-start="clip"] &': { display: 'inline-flex' } }),
  anchor: css.class({ position: 'relative', display: 'inline-flex' }),
  // While planning: a quiet accent chip in the row, its × leaving plan mode.
  planChip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    height: '28px',
    paddingLeft: 1,
    borderRadius: 'md',
    backgroundColor: 'accent-subtle',
    color: 'accent-ink',
    fontSize: 'sm',
    // Without its × the chip is its glyph alone; beside every send on the narrowest phones not even that has room.
    phone: {
      gap: 0.25,
      paddingLeft: 0.5,
      composerSends: { paddingRight: 0.5, '@container (inline-size < 21rem)': { display: 'none' } },
      '@container (inline-size < 21rem)': { paddingLeft: 1, paddingRight: 1 },
    },
    composerPaneSendsTight: { paddingRight: 1 },
    composerTouchLeast: { paddingRight: 1 },
    composerMark: { display: 'none' },
    touch: { composerBare: { display: 'none' } },
  }),
  // A phone's row without room for the × leaves plan mode from ⋯ (its Plan mode entry).
  chipClose: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    touch: { minWidth: 'tap', minHeight: 'tap' },
    padding: 0,
    border: 0,
    borderRadius: 'full',
    backgroundColor: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
    _hover: { backgroundColor: 'accent-subtle' },
    phone: { composerSends: { display: 'none' }, '@container (inline-size < 21rem)': { display: 'none' } },
    composerPaneSendsTight: { display: 'none' },
    composerTouchLeast: { display: 'none' },
  }),
  // Beside every send a phone folds Approve into ⋯ (`composer-more-component.ts`), which presses it from there; so does a narrow pane.
  approve: css.class({
    gap: 0.5,
    phone: { composerSends: { display: 'none' } },
    composerPaneSendsTight: { display: 'none' },
    composerTight: { display: 'none' },
    composerTouchLeast: { display: 'none' },
  }),
  // The kit's portal and positioner: the popover sits in the top layer, so no pane clips it.
  floating: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible', outline: 'none' }),
  popover: css.class({
    display: 'grid',
    gap: 1.5,
    boxSizing: 'border-box',
    width: 'min(300px, calc(100vw - 16px))',
    padding: 2,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    fontSize: 'sm',
    outline: 'none',
  }),
  head: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1, margin: 0 }),
  share: css.class({ color: 'fg-muted', fontVariantNumeric: 'tabular-nums', '& > strong': { color: 'fg', fontWeight: 'medium' } }),
  window: css.class({ color: 'fg', fontWeight: 'medium', fontVariantNumeric: 'tabular-nums' }),
  bar: css.class({ display: 'flex', gap: 0.25, height: '6px', borderRadius: 'full', backgroundColor: 'bg-muted', overflow: 'hidden' }),
  barPart: css.class({
    height: '100%',
    '&[data-group="system"]': { backgroundColor: 'fg-subtle' },
    '&[data-group="tools"]': { backgroundColor: 'fg-muted' },
    '&[data-group="messages"]': { backgroundColor: 'accent' },
  }),
  legend: css.class({ display: 'grid', gap: 1, margin: 0, padding: 0, listStyle: 'none' }),
  row: css.class({ display: 'flex', alignItems: 'center', gap: 1, color: 'fg-muted' }),
  rowTokens: css.class({ marginLeft: 'auto', color: 'fg', fontVariantNumeric: 'tabular-nums' }),
  compaction: css.class({ display: 'grid', gap: 0.5, paddingTop: 1.5, borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' }),
  compactionHead: css.class({ display: 'flex', alignItems: 'center', gap: 1, margin: 0, color: 'fg' }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  toggle: css.class({ gap: 0.5, color: 'fg-muted', '&[aria-pressed="true"]': { backgroundColor: 'accent-subtle', color: 'accent-ink' } }),
  // A phone's row holds attach, plan, the model, the ring and Send: Plan and Approve keep their glyphs, their words are for screen readers.
  planWord: css.class({
    phone: { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)' },
    composerPane: { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)' },
    composerTouchFull: { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)' },
  }),
  // The auto-retry chip (owner: a tick in the chat, no fixed window: the follow-up runs as soon as the limit the account
  // names expires). Its switch alone says on or off: the chip stays quiet in both states, never tinted (owner, 2026-12-31:
  // a tinted chip around a lit switch says the same thing twice).
  quotaChip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    height: '28px',
    paddingInline: 1,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&:disabled': { opacity: 0.5, cursor: 'default' },
  }),
  quotaWord: css.class({ phone: { display: 'none' }, touch: { display: 'none' } }),
}

const ThreadContextDef = Html.component({
  name: 'ThreadContext',
  props: ThreadContextProps,
  model: ThreadContextModel,
  message: ThreadContextMessage,
  events: ThreadContextEvents,
})

type View = Html.H<ThreadContextMessage>

const approx = (count: number) => `~${tokens(count)}`

const sheet = (h: View, model: ThreadContextModel, report: Report) => {
  const id = (base: string) => headerId(model.facts, base)
  const grouped = groups.map(group => ({
    ...group,
    tokens: report.sections.filter(part => group.sections.includes(part.section)).reduce((sum, part) => sum + part.tokens, 0),
  }))
  const left = Math.max(0, report.compactAt - report.used)
  return [
    h.p
      .attr('id', id('context-window'))
      .class(styles.head)
      .children(
        h.span.class(styles.share).children(h.strong.children(`${report.percent}%`), ' of context used'),
        h.span.class(styles.window).children(`${approx(report.used)} / ${tokens(report.size)}`),
      ),
    h.div
      .class(styles.bar)
      .attr('aria-hidden', 'true')
      .children(
        ...grouped.map(group =>
          h.div
            .key(group.id)
            .class(styles.barPart)
            .attr('data-group', group.id)
            .style({ width: `${report.size === 0 ? 0 : Math.min(100, (group.tokens / report.size) * 100)}%` }),
        ),
      ),
    h.ul
      .attr('id', id('context-sections'))
      .class(styles.legend)
      .attr('aria-label', 'Where the tokens go')
      .children(
        ...grouped.map(group =>
          h.li
            .key(group.id)
            .class(styles.row)
            .attr('data-section', group.id)
            .children(h.span.class(swatches[group.id]).attr('aria-hidden', 'true'), group.label, h.span.class(styles.rowTokens).children(approx(group.tokens))),
        ),
      ),
    h.div
      .attr('id', id('context-compaction'))
      .class(styles.compaction)
      .children(
        h.p
          .class(styles.compactionHead)
          .children(
            h.span.class(iconMasks.compact).attr('aria-hidden', 'true'),
            report.compaction.wouldRun ? 'Compacts before the next call' : `Compacts in ${approx(left)}`,
          ),
        h.p.class(styles.note).children(compactionLine(report)),
      ),
    model.error === '' ? null : h.p.class(inlineError).attr('role', 'alert').children(model.error),
  ]
}

/**
 * The sheet on `@effect/ui-kit`'s Popover, the page's one popover system (the model picker and the account cards use
 * it): in the top layer above the ring that opens it, at its end, flipped and shifted inside the window, closed by Escape or a press outside, with
 * the focus back on the ring.
 */
const popover = (h: View, model: ThreadContextModel) => {
  const id = (base: string) => headerId(model.facts, base)
  const report = model.report
  return Popover(h, {
    key: 'context-sheet',
    props: {
      open: model.open && report !== null,
      id: id('context-sheet-layer'),
      // Anchored to the ring that opens it (owner 2026-12-11: hung off the composer card, it read as unrelated to the
      // ring), above it and aligned to its end, flipped and shifted inside the window.
      triggerId: id('context-meter'),
      anchor: id('context-meter'),
      side: 'top',
      align: 'end',
      sideOffset: 8,
      collisionPadding: 8,
      // The kit places the positioner once before the popup has its width: an "absolute" portal at the document's origin
      // then reached past a phone's page for a frame (708 px, the redesign walk); "fixed" keeps it out of the scroll width.
      positionMethod: 'fixed',
    },
    onEmit: { RequestedOpen: () => undefined, RequestedClose: () => ThreadContextMessage.Closed(), Settled: () => undefined },
    view: parts => {
      const portal = parts.portal(h.dialog.class(styles.floating))
      return h.span.children(
        ...(portal === undefined || report === null
          ? []
          : [
              portal.children(
                parts.positioner(h.div.class(styles.floating)).children(
                  parts
                    .popup(h.div)
                    .attr('id', id('context-sheet'))
                    .class(classes(styles.popover, phoneTargets))
                    .attr('aria-label', 'Context window')
                    .children(...sheet(h, model, report)),
                ),
              ),
            ]),
      )
    },
  })
}

/** The context ring beside Send: its title says the share, a click opens the popover above it. */
const meter = (h: View, model: ThreadContextModel) => {
  const id = (base: string) => headerId(model.facts, base)
  const report = model.report
  const level = report === null ? 'low' : levelOf(report.percent, report.compactAt, report.size)
  const label = report === null ? 'Context window' : `${report.percent}% of context used`
  return (
    h.button
      .attr('id', id('context-meter'))
      .attr('data-context-meter', '')
      .class(meterButton)
      .attr('type', 'button')
      .attr('data-level', level)
      .attr('data-percent', report === null ? '' : String(report.percent))
      .attr('aria-label', label)
      .attr('aria-expanded', model.open ? 'true' : 'false')
      .attr('aria-haspopup', 'dialog')
      .attr('aria-controls', id('context-sheet'))
      .attr('data-tip', label)
      .on('click', ThreadContextMessage.Toggled())
      // A click leaves the focus on the ring, outside the popover's own Escape: the ring closes it then.
      .on('keydown', ({ key }) => (key === 'Escape' && model.open ? ThreadContextMessage.Closed() : undefined), { preventDefault: true })
      .children(
        h.span
          .class(rings[level])
          .style({ '--context-fill': `${Math.min(100, Math.max(report?.percent ?? 0, 1))}%` })
          .attr('aria-hidden', 'true'),
      )
  )
}

/** DSH's `+` at the row's start: it opens this composer's menu of commands and skills, the one `/` opens too. */
const plusButton = (h: Html.H<ThreadContextMessage>, model: ThreadContextModel) =>
  h.button
    .attr('type', 'button')
    .attr('id', headerId(model.facts, 'attach'))
    .attr('aria-controls', headerId(model.facts, 'mentions'))
    .attr('aria-label', 'Commands, skills and files')
    .attr('data-tip', 'Commands, skills and files')
    .class(classes(buttonClasses.composerPlus, phoneTargets))
    .on('click', ThreadContextMessage.PressedPlus())
    .children(
      h.span.class(classes(iconMasks.plus, styles.startPlus)).attr('data-part', 'start-plus').attr('aria-hidden', 'true'),
      h.span.class(classes(iconMasks.attach, styles.startClip)).attr('data-part', 'start-clip').attr('aria-hidden', 'true'),
    )

const loadFor = (threadId: string) => (threadId === '' ? [] : [LoadContext.make({ threadId })])

const ThreadContextNoDeps = ThreadContextDef.make({
  init: $ => {
    const facts = threadHeaderChannels.of($.props.panel).current()
    const started = $.set({
      facts,
      open: false,
      report: facts.threadId === '' ? null : contextReports.of(facts.threadId).current(),
      busy: false,
      error: '',
    })
    return $.props.part === 'meter' ? started.run(...loadFor(facts.threadId)) : started
  },
  subscriptions: $ => {
    const threadId = $.model.facts.threadId
    return [
      Subscription.make('facts', threadHeaderChannels.of($.props.panel).changes.pipe(Stream.map(facts => ThreadContextMessage.Received({ facts })))),
      threadId === '' ? false : Subscription.make('reports', threadId, reportsOf),
      threadId === '' || $.props.part !== 'meter' ? false : Subscription.make('turns', threadId, finishedTurns),
      threadId === '' || $.props.part !== 'meter' ? false : Subscription.make('mode', threadId, modeChanges),
    ]
  },
  update: {
    Received: ($, { facts }) => {
      if (facts.threadId === $.model.facts.threadId) return $.evolve({ facts })
      const next = $.set({
        facts,
        open: false,
        report: facts.threadId === '' ? null : contextReports.of(facts.threadId).current(),
        busy: false,
        error: '',
      })
      return $.props.part === 'meter' ? next.run(...loadFor(facts.threadId)) : next
    },
    Refresh: $ => $.run(...loadFor($.model.facts.threadId)),
    // Loads cross (thread opened, turn finished, sheet opened): an older prompt never replaces a newer one.
    Loaded: ($, { threadId, report }) =>
      threadId !== $.model.facts.threadId
        ? $
        : $.evolve({ report: $.model.report !== null && $.model.report.through > report.through ? $.model.report : report, busy: false, error: '' }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
    Toggled: $ => ($.model.open ? $.evolve({ open: false }) : $.evolve({ open: true }).run(...loadFor($.model.facts.threadId))),
    Closed: $ => $.evolve({ open: false }),
    SwitchedMode: ($, { mode }) =>
      $.model.busy || $.model.facts.threadId === ''
        ? $
        : $.evolve({ busy: true, error: '' }).run(SetAgentMode.make({ threadId: $.model.facts.threadId, mode })),
    ToggledQuotaResume: $ =>
      $.model.busy || $.model.facts.threadId === '' || $.model.report === null || $.model.report.quotaResume === null
        ? $
        : $.evolve({ busy: true, error: '' }).run(SetQuotaResume.make({ threadId: $.model.facts.threadId, enabled: !$.model.report.quotaResume })),

    ApprovedPlan: $ =>
      $.model.busy || $.model.facts.threadId === '' ? $ : $.evolve({ busy: true, error: '' }).run(ApprovePlan.make({ threadId: $.model.facts.threadId })),
    Approved: ($, { runId }) => {
      const next = $.evolve({ busy: false, report: $.model.report === null ? null : { ...$.model.report, mode: 'build' } }).run(
        ...loadFor($.model.facts.threadId),
      )
      return runId === null ? next : next.emit(ThreadContextEvents.StartedRun({ runId }))
    },
    PressedPlus: $ => $.run(OpenCommands.make({ menuId: headerId($.model.facts, 'mentions') })),
    Opened: $ => $,
  },
  view: (h, model) => {
    if (h.props.part === 'plus') return plusButton(h, model)
    if (model.facts.threadId === '') return h.span
    const report = model.report
    if (h.props.part === 'meter') return h.span.class(styles.anchor).children(meter(h, model), popover(h, model))
    const id = (base: string) => headerId(model.facts, base)
    // The auto-retry chip: this thread keeps a tick when a turn a spent plan ended goes on by itself, on another account or
    // at the reset (agent-runtimes' `quotaResume`); pressing it flips the thread's own choice.
    if (h.props.part === 'quota') {
      if (report === null || report.quotaResume === null) return h.span
      const on = report.quotaResume
      const words = on ? 'Auto-retry on quota reset' : 'Auto-retry off'
      return h.span.class(styles.part).children(
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: ThreadContextMessage.ToggledQuotaResume() })
          .attr('id', id('quota-toggle'))
          .attr('data-quota-toggle', '')
          .attr('role', 'switch')
          .attr('aria-checked', on ? 'true' : 'false')
          .attr('aria-label', words)
          .attr(
            'data-tip',
            on
              ? `${words}: this thread goes on by itself, on another account with room or at the reset`
              : `${words}: press to go on by itself after a quota stop`,
          )
          .class(styles.quotaChip)
          .children(h.span.class(switchSmallTrack).attr('aria-hidden', 'true'), h.span.class(styles.quotaWord).children('Auto-retry')),
      )
    }

    // DSH keeps plan mode out of the row until it is on (the `+` menu and /plan enable it): then a chip says so, its ×
    // leaves it, and Approve hands the plan to a build turn.
    if (report?.mode !== 'plan')
      return model.error === '' ? h.span : h.span.attr('id', id('mode-error')).class(inlineError).attr('role', 'alert').children(model.error)
    return h.span
      .attr('id', id('mode-bar'))
      .class(styles.part)
      .attr('data-mode', 'plan')
      .children(
        h.span.class(styles.planChip).children(
          h.span.class(iconMasks.plan).attr('aria-hidden', 'true'),
          h.span.class(styles.planWord).children('Plan'),
          Button(h, { props: { type: 'button', disabled: model.busy }, onPress: ThreadContextMessage.SwitchedMode({ mode: 'build' }) })
            .attr('id', id('plan-toggle'))
            .attr('aria-pressed', 'true')
            .attr('aria-label', 'Leave only reads')
            .attr('data-tip', 'Leave only reads')
            .class(classes(styles.chipClose, phoneTargets))
            .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
        ),
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: ThreadContextMessage.ApprovedPlan() })
          .attr('id', id('plan-approve'))
          .attr('data-plan-approve', '')
          .attr('data-tip', 'Approve the plan and build it')
          .class(classes(buttonClasses.ghostSm, styles.approve, phoneTargets))
          .children(h.span.class(iconMasks.check).attr('aria-hidden', 'true'), h.span.class(styles.planWord).children('Approve')),
        !(model.error === '' || model.open) && h.span.attr('id', id('mode-error')).class(inlineError).attr('role', 'alert').children(model.error),
      )
  },
})

/** The context on Effect UI: its Commands read through the page's connection, provided by the island at mount. */
export const ThreadContext = ThreadContextNoDeps.pipe(
  Component.provide(LoadContext.layer),
  Component.provide(SetAgentMode.layer),
  Component.provide(SetQuotaResume.layer),
  Component.provide(ApprovePlan.layer),
  Component.provide(OpenCommands.layer),
)
