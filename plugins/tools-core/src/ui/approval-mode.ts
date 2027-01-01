import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { ApprovalMode as ModeSchema, approvalsGetMode, approvalsSetMode } from '../contracts.ts'
import { Effect, Layer, Option, Schema } from 'effect'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { ThreadId, islandParams } from '@notrecode/web-plugin/island-params'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'

/**
 * The Approval mode panel (`plans/channel-parity.md`, rank 2): one thread's tool policy — `approvals.getMode` for the
 * mode in effect and where it came from, and `approvals.setMode` to set it here or clear it back to the inherited one.
 * The write is a person's own decision, so every control is human: choosing does nothing, Apply states the change, and
 * `full-access` (nothing asks, anywhere) needs a second, explicit confirmation. An Effect UI island whose `threadId` is
 * a panel param (`IslandParams`), so two threads' panels never share one control.
 */

/** The mode a thread runs its tools under: the operation's own Schema is the source, the older `full-auto` included. */
type Mode = typeof ModeSchema.Type

/** The modes a person picks, here and on the composer's chip: `full-auto` is the older name of `full-access` and is never written. */
export const choices = [
  { mode: 'ask', label: 'Ask', hint: 'Every file change and command asks first.' },
  { mode: 'auto-edit', label: 'Auto-edit', hint: 'File changes run; commands still ask.' },
  { mode: 'auto-review', label: 'Auto-review', hint: 'Each call that would ask goes to decide.ask first: a pass runs it, a fail refuses it.' },
  { mode: 'full-access', label: 'Full access', hint: 'Nothing asks: file tools, processes, code mode and MCP callers’ writes run unasked.' },
] as const satisfies ReadonlyArray<{ readonly mode: Mode; readonly label: string; readonly hint: string }>

export const ModeSource = Schema.Literals(['thread', 'parent', 'project', 'default'])
type ModeSource = typeof ModeSource.Type

export const ApprovalModeMessage = UiSchema.TaggedEnum({
  Loaded: { threadId: Schema.String, mode: Schema.NullOr(ModeSchema), source: Schema.NullOr(ModeSource) },
  ClickedMode: { mode: ModeSchema },
  ClickedApply: {},
  ClickedReset: {},
  Confirmed: {},
  Cancelled: {},
  Applied: { level: Schema.Literals(['thread', 'project']), id: Schema.String, mode: Schema.NullOr(ModeSchema) },
  /** The panel was opened without its `threadId` param: its one line is the hint that names it. */
  Refused: { hint: Schema.String },
  Failed: { message: Schema.String },
})

/** The parameters this panel reads: the thread whose approval mode it shows and sets. */
const ThreadParams = Schema.Struct({ threadId: ThreadId })

/**
 * The scope a read asks for: one thread's mode, or the mode a thread that does not exist yet would get (its project's,
 * else the installation's). Absent, the read is the panel's own thread, from its params.
 */
export const ReadScope = Schema.Struct({ thread: Schema.optionalKey(Schema.String), project: Schema.optionalKey(Schema.String) })

/** `approvals.getMode` for one scope, as the message the reading view handles next. */
const asked = (client: typeof KernelClient.Service, scope: typeof ReadScope.Type, threadId: string) =>
  client.invoke(approvalsGetMode, scope).pipe(
    Effect.match({
      onSuccess: read => ApprovalModeMessage.Loaded({ threadId, mode: read.mode, source: read.source }),
      onFailure: error => ApprovalModeMessage.Failed({ message: describeError(error) }),
    }),
  )

/**
 * `approvals.getMode` for the panel's thread. A panel built without that param has nothing to read, so it answers at
 * once and the view draws the refusal's one line: no call, and no default claimed.
 */
export class LoadMode extends Command.Service<LoadMode>()('approval-mode-island/LoadMode', {
  args: { scope: Schema.optionalKey(ReadScope) },
  success: ApprovalModeMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      // The panel's params are fixed when its host builds this layer: the panel is refused here, not retried later.
      const params = yield* IslandParams

      return ({ scope }: { readonly scope?: typeof ReadScope.Type | undefined }) =>
        scope === undefined
          ? islandParams(ThreadParams).pipe(
              Effect.provideService(IslandParams, params),
              Effect.flatMap(({ threadId }) => asked(client, { thread: threadId }, threadId)),
              Effect.catchTag('notrecode/web/IslandParamsInvalid', error => Effect.succeed(ApprovalModeMessage.Refused({ hint: error.hint }))),
            )
          : asked(client, scope, scope.thread ?? '')
    }),
  )
}

/** What a composer hands its approval mode chip: the thread it writes in (`''` before the first send) and its folder. */
const ComposerParams = Schema.Struct({ threadId: Schema.String, project: Schema.optionalKey(Schema.String) })

/**
 * The mode a composer holds: its thread's, or the one a thread that does not exist yet would get — its project's, else the
 * installation's — so the chip names the mode a new thread will run in before the person has sent anything.
 */
export class LoadComposerMode extends Command.Service<LoadComposerMode>()('approval-mode-island/LoadComposerMode', {
  args: {},
  success: ApprovalModeMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams

      return () => {
        const held = Option.getOrUndefined(Schema.decodeUnknownOption(ComposerParams)(params))
        const threadId = held?.threadId ?? ''
        const project = held?.project ?? ''
        const scope = threadId !== '' ? { thread: threadId } : project === '' ? {} : { project }

        return asked(client, scope, threadId)
      }
    }),
  )
}

/** `approvals.setMode` on one thread; `mode: null` clears this thread's own setting and inherits again. */
/** Full access asks first: a person answers it in the page dialog, and their answer is `Confirmed` or `Cancelled`. */
export class AskConfirm extends Command.Service<AskConfirm>()('approval-mode-island/AskConfirm', {
  args: { title: Schema.String, body: Schema.String, confirmLabel: Schema.String, danger: Schema.Boolean },
  success: ApprovalModeMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({
        title,
        body,
        confirmLabel,
        danger,
      }: {
        readonly title: string
        readonly body: string
        readonly confirmLabel: string
        readonly danger: boolean
      }) =>
        askPerson<typeof ApprovalModeMessage.Type>(dialogs, {
          plugin: 'approvals',
          title,
          body,
          confirmLabel,
          tone: danger ? 'danger' : 'primary',
          yes: ApprovalModeMessage.Confirmed(),
          no: ApprovalModeMessage.Cancelled(),
          busy: message => ApprovalModeMessage.Failed({ message }),
        })
    }),
  )
}

export class SetMode extends Command.Service<SetMode>()('approval-mode-island/SetMode', {
  args: { level: Schema.Literals(['thread', 'project']), id: Schema.String, mode: Schema.NullOr(ModeSchema) },
  success: ApprovalModeMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ level, id, mode }: { readonly level: 'thread' | 'project'; readonly id: string; readonly mode: Mode | null }) =>
        client.invoke(approvalsSetMode, { level, id, mode }).pipe(
          Effect.match({
            onSuccess: result => ApprovalModeMessage.Applied({ level: result.level, id: result.id, mode: result.mode }),
            onFailure: error => ApprovalModeMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** What a person answers before a thread runs unasked. */
export const fullAccessQuestion = {
  title: 'Turn on full access for this thread?',
  body: 'Full access asks nothing: file changes, commands, processes, code mode and MCP callers’ writes run without a question.',
  confirmLabel: 'Turn on full access',
  danger: true,
} as const

const styles = {
  effective: css.class({ margin: 0, fontSize: 'md', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }),
  choices: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  scope: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  // The button's own class keeps one line; a choice's words wrap inside it, so a sidebar never cuts them.
  choiceLabel: css.class({ maxWidth: '100%', fontWeight: 'medium', fontSize: 'sm', whiteSpace: 'normal' }),
  choiceHint: css.class({ maxWidth: '100%', color: 'fg-muted', fontSize: 'sm', whiteSpace: 'normal', overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
}

const ApprovalModeModel = Schema.Struct({
  threadId: Schema.String,
  /** The mode the last read answered; `null` until a read for a thread succeeded. */
  mode: Schema.NullOr(ModeSchema),
  /** Where that mode came from: the thread's own setting, its project's, or the installation default. */
  source: Schema.NullOr(ModeSource),
  /** What the controls show: the choice under the pointer, never a write. */
  choice: Schema.NullOr(ModeSchema),
  /** A read for a real thread came back: nothing can be applied before it does. */
  loaded: Schema.Boolean,
  /** The full-access confirmation is open: the second, explicit human step before asking for nothing. */
  confirming: Schema.Boolean,
  notice: Schema.String,
  /** The hint of the refusal a panel opened without its `threadId` param draws, `''` while it has one. */
  refusal: Schema.String,
  error: Schema.String,
  busy: Schema.Boolean,
})

type ApprovalModeModel = typeof ApprovalModeModel.Type

const ApprovalModeDef = Html.component({ name: 'ApprovalMode', model: ApprovalModeModel, message: ApprovalModeMessage, events: IslandEvents })

/** The mode in the user's words, with the older name of `full-access` named as such rather than silently renamed. */
const modeName = (mode: Mode): string => (mode === 'full-auto' ? 'full-access (older name `full-auto`)' : mode)

export const sourceText = {
  thread: 'set for this thread',
  parent: 'from the thread it was started from',
  project: 'from this project’s setting',
  default: 'the installation default',
} as const satisfies Record<ModeSource, string>

/** The read the controls start from: the mode in effect, with the older `full-auto` shown as the mode it means. */
export const choiceOf = (mode: Mode): (typeof choices)[number]['mode'] => (mode === 'full-auto' ? 'full-access' : mode)

const choiceFor = (mode: Mode) => choices.find(choice => choice.mode === mode)

/**
 * What this mode covers, said as it is (quality-web-real finding 3). Claude Code and Codex ask mid-turn on the run's own
 * approval card, as the native agent does; the other CLIs have no way to ask, so they refuse the write, and the way
 * through is the native agent, never a wider mode. A CLI reads its mode once, when its turn starts.
 */
const scopeNote =
  'This mode covers the native agent, Claude Code and Codex: what must be asked waits on the run’s approval card. Other subscription CLIs (Copilot, Vibe, pi…) cannot ask, so they refuse the write; ask the native agent to run it instead. In a turn already running, a CLI’s own tools keep the mode it started with; a change reaches them from the next turn.'

export const ApprovalModeNoDeps = ApprovalModeDef.make({
  init: $ =>
    $.set({ threadId: '', mode: null, source: null, choice: null, loaded: false, confirming: false, notice: '', refusal: '', error: '', busy: false }).run(
      LoadMode.make(),
    ),
  update: {
    Loaded: ($, { threadId, mode, source }) =>
      $.evolve({
        threadId,
        mode,
        source,
        choice: mode === null ? null : choiceOf(mode),
        loaded: threadId !== '' && mode !== null,
        confirming: false,
        busy: false,
        error: '',
      }),
    // A choice is not a write: the panel states what Apply would set, and nothing runs.
    ClickedMode: ($, { mode }) => ($.model.loaded && !$.model.busy ? $.evolve({ choice: mode, confirming: false, notice: '', error: '' }) : $.evolve({})),
    ClickedApply: $ => {
      const { choice, loaded, busy, confirming } = $.model
      if (!loaded || busy || choice === null) return $.evolve({})
      if (choice === 'full-access' && !confirming) return $.evolve({ confirming: true, error: '' }).run(AskConfirm.make(fullAccessQuestion))
      return $.evolve({ confirming: false, busy: true, notice: '', error: '' }).run(SetMode.make({ level: 'thread', id: $.model.threadId, mode: choice }))
    },
    // Clearing this thread's own setting: the project's setting, then the default, applies again.
    ClickedReset: $ => {
      const { loaded, busy, threadId } = $.model
      if (!loaded || busy) return $.evolve({})
      return $.evolve({ confirming: false, busy: true, notice: '', error: '' }).run(SetMode.make({ level: 'thread', id: threadId, mode: null }))
    },
    Confirmed: $ => {
      const { choice, loaded, busy, confirming, threadId } = $.model
      if (!loaded || busy || !confirming || choice !== 'full-access') return $.evolve({})
      return $.evolve({ confirming: false, busy: true, notice: '', error: '' }).run(SetMode.make({ level: 'thread', id: threadId, mode: choice }))
    },
    Cancelled: $ => $.evolve({ confirming: false }),
    // The write answered: re-read the same thread, so the panel never shows the change it asked for as the change made.
    Applied: ($, { id }) => $.evolve({ busy: false, notice: `Saved the approval mode of thread ${id}.`, error: '' }).run(LoadMode.make()),
    Refused: ($, { hint }) => $.evolve({ threadId: '', mode: null, source: null, choice: null, loaded: false, refusal: hint, busy: false, error: '' }),
    Failed: ($, { message }) => $.evolve({ busy: false, confirming: false, error: message }),
  },
  view: (h, model) => {
    const panel = { 'data-approval-mode-panel': '' }
    // No thread: the panel says which one to open and offers no control, so nothing can be written for the wrong thread.
    if (model.threadId === '' && model.error === '')
      return h.section
        .attrs(panel)
        .attr('data-panel-page', '')
        .class(panelClasses.pageLane)
        .children(
          PanelParts.header(h, { title: 'Approval mode', subtitle: 'Whether a tool call in this thread asks before it runs.' }),
          h.p
            .attrs({ 'data-approval-mode-empty': '' })
            .class(panelClasses.note)
            .children(model.refusal === '' ? 'Open a thread first: its approval mode says whether a tool change asks before it runs.' : model.refusal),
        )
    return h.section
      .attrs(panel)
      .attr('aria-busy', String(model.busy))
      .attr('data-panel-page', '')
      .class(classes(panelClasses.pageLane, phoneTargets))
      .children(
        PanelParts.header(h, { title: 'Approval mode', subtitle: 'Whether a tool call in this thread asks before it runs.' }),
        model.error === ''
          ? h.p.attrs({ 'data-approval-mode-error': '' })
          : h.p.attrs({ 'data-approval-mode-error': '' }).attr('role', 'alert').class(panelClasses.error).children(model.error),
        model.notice === '' ? [] : h.p.attrs({ 'data-approval-mode-notice': '' }).attr('role', 'status').class(panelClasses.note).children(model.notice),
        model.mode === null || model.source === null
          ? []
          : h.p
              .attrs({ 'data-approval-mode-effective': model.mode, 'data-approval-mode-source': model.source })
              .class(styles.effective)
              .children(`Now: ${modeName(model.mode)} — ${sourceText[model.source]}.`),
        model.loaded ? h.p.attr('data-approval-mode-scope', '').class(styles.scope).children(scopeNote) : [],
        model.loaded
          ? h.div
              .attr('role', 'group')
              .attr('aria-label', 'Approval mode for this thread')
              .attr('data-approval-mode-choices', '')
              .class(styles.choices)
              .children(
                ...choices.map(choice =>
                  // A segmented choice, not a write: the pressed state is the panel's choice, and Apply states it.
                  Button(h, { props: { type: 'button', disabled: model.busy }, onPress: ApprovalModeMessage.ClickedMode({ mode: choice.mode }) })
                    .attr('data-approval-mode-choice', choice.mode)
                    .attr('aria-pressed', String(model.choice === choice.mode))
                    .class(buttonClasses.choice)
                    .children(
                      h.span.class(styles.choiceLabel).children(choice.label),
                      h.span.class(styles.choiceHint).children(choiceFor(choice.mode)?.hint ?? ''),
                    ),
                ),
              )
          : [],
        model.loaded
          ? h.div.class(styles.actions).children(
              Button(h, { props: { type: 'button', disabled: model.busy || model.choice === null }, onPress: ApprovalModeMessage.ClickedApply() })
                .attr('data-action', 'apply-approval-mode')
                .class(buttonClasses.primarySm)
                .children('Apply'),
              Button(h, { props: { type: 'button', disabled: model.busy }, onPress: ApprovalModeMessage.ClickedReset() })
                .attr('data-action', 'reset-approval-mode')
                .class(buttonClasses.secondarySm)
                .children('Reset to the inherited mode'),
            )
          : [],
      )
  },
})

/**
 * Approval mode on Effect UI: the component with its Commands. Its one upward event is every island's; nothing to report
 * yet, since the mode is the panel's own data and no write navigates.
 */
export const ApprovalMode = ApprovalModeNoDeps.pipe(
  Component.provide([LoadMode.layer, SetMode.layer, AskConfirm.layer.pipe(Layer.provide(PageDialog.layer))], { local: true }),
)

export const ApprovalModeEvents = IslandEvents

export default { component: ApprovalMode, events: ApprovalModeEvents } satisfies IslandModule
